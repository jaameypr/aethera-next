import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ProjectModel, type IProject } from "@/lib/db/models/project";
import { ServerModel } from "@/lib/db/models/server";
import { BackupModel } from "@/lib/db/models/backup";
import { RouteHoldModel } from "@/lib/db/models/route-hold";
import {
  ProjectLogModel,
  type IProjectLog,
  type ProjectLogAction,
} from "@/lib/db/models/project-log";
import { AccessRefusalError, badRequest, conflict, notFound } from "@/lib/api/errors";
import { UserModel } from "@/lib/db/models/user";
import { changingMembers } from "@/lib/services/access-turns";
import { grantIfAbsent } from "@/lib/services/permission-grant.service";
import { heldPermissions } from "@/lib/services/permission-check";
import { decidingPermission } from "@/lib/permissions";

const KEY_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// ---------------------------------------------------------------------------
// Role → server permission presets
// ---------------------------------------------------------------------------

export type ProjectMemberRole = "admin" | "manager" | "viewer" | "member";

export const ROLE_SERVER_PERMISSIONS: Record<ProjectMemberRole, string[]> = {
  admin:   ["server.start", "server.stop", "server.console", "server.files", "server.backups", "server.settings"],
  manager: ["server.start", "server.stop", "server.console", "server.files", "server.backups"],
  member:  ["server.start", "server.stop", "server.console", "server.files", "server.backups"], // same as manager
  viewer:  [],
};

/** What a role gives on each server of the project. */
type RoleAccess = { serverId: mongoose.Types.ObjectId; permissions: string[] }[];

/**
 * What `role` gives on each server of the project. Given by `grantor` (an
 * admin; null: the owner), each server's are cut down to what the grantor
 * holds on it: no one hands out more than they hold.
 */
async function accessOfRole(
  projectKey: string,
  role: ProjectMemberRole,
  grantor: string | null = null,
): Promise<RoleAccess> {
  const preset = ROLE_SERVER_PERMISSIONS[role] ?? [];
  const servers = await ServerModel.find({ projectKey }).select("_id access").lean();
  return servers.map((server) => {
    const held = grantor
      ? (server.access?.find((a) => a.userId.toString() === grantor)?.permissions ?? [])
      : null;
    return { serverId: server._id, permissions: held ? preset.filter((p) => held.includes(p)) : preset };
  });
}

/**
 * Gives a member their role's permissions on each server. What they have on
 * one already (given there by the owner, before they were in the project)
 * stays: they get their role's beside it.
 */
async function giveAccess(userId: string, access: RoleAccess): Promise<void> {
  for (const { serverId, permissions } of access) {
    if (permissions.length === 0) continue;
    const added = await ServerModel.updateOne(
      { _id: serverId, "access.userId": userId },
      { $addToSet: { "access.$.permissions": { $each: permissions } } },
    );
    if (added.matchedCount === 0) {
      await ServerModel.updateOne(
        { _id: serverId, "access.userId": { $ne: userId } },
        { $push: { access: { userId, permissions } } },
      );
    }
  }
}

/** Takes from a member, on each server, what is not among `access` there. */
async function cutAccess(userId: string, access: RoleAccess): Promise<void> {
  for (const { serverId, permissions } of access) {
    if (permissions.length === 0) {
      await ServerModel.updateOne({ _id: serverId }, { $pull: { access: { userId } } });
    } else {
      await ServerModel.updateOne(
        { _id: serverId, "access.userId": userId },
        { $pull: { "access.$.permissions": { $nin: permissions } } },
      );
    }
  }
}

// ---------------------------------------------------------------------------

export async function listProjects(userId: string): Promise<IProject[]> {
  await connectDB();
  return ProjectModel.find({
    $or: [{ owner: userId }, { "members.userId": userId }],
  })
    .sort({ name: 1 })
    .lean<IProject[]>();
}

export async function getProject(key: string): Promise<IProject | null> {
  await connectDB();
  return ProjectModel.findOne({ key }).lean<IProject>();
}

export interface MemberWithUsername {
  userId: string;
  username: string;
  role: ProjectMemberRole;
  serverAccess: { serverId: string; serverName: string; permissions: string[] }[];
}

export async function getMembersWithUsernames(
  projectKey: string,
): Promise<MemberWithUsername[]> {
  await connectDB();

  const project = await ProjectModel.findOne({ key: projectKey }).lean<IProject>();
  if (!project || project.members.length === 0) return [];

  const memberIds = project.members.map((m) => m.userId.toString());

  const [users, servers] = await Promise.all([
    UserModel.find({ _id: { $in: memberIds } }).select("_id username").lean(),
    ServerModel.find({ projectKey }).select("_id name access").lean(),
  ]);

  const usernameMap = new Map(users.map((u) => [u._id.toString(), u.username as string]));

  return project.members.map((m) => {
    const uid = m.userId.toString();
    const serverAccess = servers
      .map((s) => {
        const entry = (s.access as { userId: unknown; permissions: string[] }[]).find(
          (a) => a.userId?.toString() === uid,
        );
        return entry
          ? { serverId: s._id.toString(), serverName: s.name as string, permissions: entry.permissions }
          : null;
      })
      .filter(Boolean) as { serverId: string; serverName: string; permissions: string[] }[];

    return {
      userId: uid,
      username: usernameMap.get(uid) ?? uid,
      role: m.role as ProjectMemberRole,
      serverAccess,
    };
  });
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/** The most characters a project's name has (as the create dialog allows). */
export const PROJECT_NAME_MAX = 64;

/** A project's name as it is saved: text, trimmed, not empty, at most PROJECT_NAME_MAX characters. */
export function parseProjectName(name: unknown): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) throw badRequest("Project name is required");
  if (trimmed.length > PROJECT_NAME_MAX) {
    throw badRequest(`Project name must be at most ${PROJECT_NAME_MAX} characters`);
  }
  return trimmed;
}

/**
 * Whether `userId` may create a project now: they hold `project.create` (its
 * old name `projects.create` counts as it, see permissions), and own fewer
 * projects than the limit its entry names, if it names one. 403 otherwise.
 */
async function assertMayCreateProject(userId: string): Promise<number | null> {
  const held = await heldPermissions(userId);
  const entry = held && decidingPermission(held.userPermissions, held.rolePermissions, "project.create");
  if (!entry?.allow) throw new AccessRefusalError(403, "Insufficient permissions", "PROJECT_CREATE_DENIED");

  // A limit is named on the entry itself; a wildcard that grants it names none.
  if (entry.name !== "project.create" || entry.value == null) return null;
  const limit = parseInt(String(entry.value), 10);
  if (isNaN(limit) || limit <= 0) return null;
  const existingCount = await ProjectModel.countDocuments({ owner: userId });
  if (existingCount >= limit) throw projectLimit(limit);
  return limit;
}

const projectLimit = (limit: number) =>
  new AccessRefusalError(403, `Project limit reached (${limit})`, "PROJECT_LIMIT", { limit });

export async function createProject(data: {
  name: string;
  key: string;
  owner: string;
}): Promise<IProject> {
  await connectDB();

  // Who may, before anything about the request is answered.
  const limit = await assertMayCreateProject(data.owner);

  const key = typeof data.key === "string" ? data.key.toLowerCase().trim() : "";
  if (!KEY_REGEX.test(key)) {
    throw badRequest(
      "Project key must be lowercase alphanumeric with hyphens (e.g. my-project)",
    );
  }
  const name = parseProjectName(data.name);

  const existing = await ProjectModel.findOne({ key }).lean();
  if (existing) {
    throw conflict(`A project with key "${key}" already exists`);
  }

  const project = await ProjectModel.create({
    name,
    key,
    owner: data.owner,
    members: [],
  });

  // Creates at once all counted the projects before any of them: counted
  // again with this one saved, the last of them finds one too many, whatever
  // their order. It goes again (two that see each other both do: never one
  // too many, and trying again works).
  if (limit !== null && (await ProjectModel.countDocuments({ owner: data.owner })) > limit) {
    await ProjectModel.deleteOne({ _id: project._id });
    throw projectLimit(limit);
  }

  // --- Auto-Permissions für den Ersteller ---
  await grantIfAbsent(data.owner, `project.read:${key}`);
  await grantIfAbsent(data.owner, `project.write:${key}`);

  return project.toObject() as IProject;
}

export async function renameProject(
  key: string,
  name: string,
): Promise<IProject> {
  await connectDB();

  const project = await ProjectModel.findOneAndUpdate(
    { key: String(key) },
    { $set: { name: parseProjectName(name) } },
    { returnDocument: "after" },
  ).lean<IProject>();

  if (!project) throw notFound(`Project "${key}" not found`);
  return project;
}

export async function deleteProject(
  key: string,
  confirmationName: string,
): Promise<void> {
  await connectDB();

  const project = await ProjectModel.findOne({ key });
  if (!project) throw notFound(`Project "${key}" not found`);

  if (project.name !== confirmationName) {
    throw badRequest(
      "Confirmation name does not match the project name",
    );
  }

  // Require all servers to be deleted first
  const serverCount = await ServerModel.countDocuments({ projectKey: key });
  if (serverCount > 0) {
    throw badRequest(
      `Projekt enthält noch ${serverCount} Server. Lösche zuerst alle Server.`,
    );
  }

  // The route names held for it stay held until their hold ends, for no
  // project: its players may still type them, and a new project with the
  // same key must not get them (#94 S-I2). Before the project goes, so a
  // project of that key never finds them as its own.
  await RouteHoldModel.updateMany({ projectKey: key }, { $set: { projectKey: deletedProjectHolder(project._id) } });
  await BackupModel.deleteMany({ serverId: { $in: [] } });
  await ProjectLogModel.deleteMany({ projectKey: key });
  await ProjectModel.deleteOne({ _id: project._id });
}

/** Who holds the route names of a deleted project: no project key can be this ("#" is no key's). */
export function deletedProjectHolder(projectId: unknown): string {
  return `#deleted:${String(projectId)}`;
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

// A member change is several writes: the project's member, and their access on
// each of its servers. Any of them can fail, or the panel can stop between
// them. So the order is: first a write that changes nothing but goes through
// only while the change is still as it was checked; then what the change
// takes away on the servers; then the member; then what it gives. Wherever it
// ends, nobody holds what the change was to take, the member is still in the
// list until the last of it is gone, and the same change made again finishes
// it. Changes of one project's members take turns (see access-turns): none
// comes between the first write and the last.

/**
 * How a member change was checked (see project-access): the conditions the
 * project document must still meet, and who hands out server permissions.
 * Without it (no caller to check), the write is unconditioned and the owner's.
 */
export interface MemberChangeChecked {
  seen: Record<string, unknown>[];
  grantor: string | null;
}

const changedMeanwhile = () =>
  new AccessRefusalError(409, "This was changed in the meantime: reload and try again", "CHANGED_MEANWHILE");

const asChecked = (checked?: MemberChangeChecked) => (checked ? { $and: checked.seen } : {});

const notAMember = () => new AccessRefusalError(404, "Member not found in project", "NOT_A_MEMBER");
const alreadyMember = () =>
  new AccessRefusalError(409, "User is already a member of this project", "ALREADY_MEMBER");

export function addMember(
  projectKey: string,
  userId: string,
  role: ProjectMemberRole,
  checked?: MemberChangeChecked,
): Promise<void> {
  return changingMembers(projectKey, async () => {
    await connectDB();

    const project = await ProjectModel.findOne({ key: projectKey });
    if (!project) throw notFound(`Project "${projectKey}" not found`);

    if (project.members.some((m) => m.userId.toString() === userId) || project.owner.toString() === userId) {
      throw alreadyMember();
    }

    // Only while they are not in it yet: two adds at once make one member.
    const added = await ProjectModel.updateOne(
      {
        key: projectKey,
        owner: { $ne: userId },
        "members.userId": { $ne: userId },
        ...asChecked(checked),
      },
      { $push: { members: { userId, role } } },
    );
    if (added.modifiedCount === 0) throw checked ? changedMeanwhile() : alreadyMember();

    await giveAccess(userId, await accessOfRole(projectKey, role, checked?.grantor));
  });
}

/** Goes through, changing nothing, only while `userId` is a member and all is as it was checked. */
async function assertStillAsChecked(projectKey: string, userId: string, checked?: MemberChangeChecked): Promise<void> {
  const result = await ProjectModel.updateOne(
    { key: projectKey, "members.userId": userId, ...asChecked(checked) },
    { $set: { updatedAt: new Date() } },
  );
  if (result.matchedCount > 0) return;
  if (checked && (await ProjectModel.exists({ key: projectKey, "members.userId": userId }))) throw changedMeanwhile();
  throw notAMember();
}

export function updateMemberRole(
  projectKey: string,
  userId: string,
  role: ProjectMemberRole,
  checked?: MemberChangeChecked,
): Promise<void> {
  return changingMembers(projectKey, async () => {
    await connectDB();
    await assertStillAsChecked(projectKey, userId, checked);

    const access = await accessOfRole(projectKey, role, checked?.grantor);
    await cutAccess(userId, access);

    const result = await ProjectModel.updateOne(
      { key: projectKey, "members.userId": userId, ...asChecked(checked) },
      { $set: { "members.$[member].role": role } },
      { arrayFilters: [{ "member.userId": new mongoose.Types.ObjectId(userId) }] },
    );
    if (result.matchedCount === 0) throw changedMeanwhile();

    await giveAccess(userId, access);
  });
}

export function removeMember(
  projectKey: string,
  userId: string,
  checked?: MemberChangeChecked,
): Promise<void> {
  return changingMembers(projectKey, async () => {
    await connectDB();
    await assertStillAsChecked(projectKey, userId, checked);

    await ServerModel.updateMany({ projectKey }, { $pull: { access: { userId } } });

    const result = await ProjectModel.updateOne(
      { key: projectKey, ...asChecked(checked) },
      { $pull: { members: { userId } } },
    );
    if (result.matchedCount === 0) throw changedMeanwhile();
  });
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

export async function getProjectLogs(
  projectKey: string,
  options: {
    page: number;
    size: number;
    excludeActions?: ProjectLogAction[];
    sort?: "asc" | "desc";
  },
): Promise<{
  entries: IProjectLog[];
  total: number;
  page: number;
  size: number;
}> {
  await connectDB();

  const filter: Record<string, unknown> = { projectKey };
  if (options.excludeActions?.length) {
    filter.action = { $nin: options.excludeActions };
  }

  const sortDir = options.sort === "asc" ? 1 : -1;

  const [entries, total] = await Promise.all([
    ProjectLogModel.find(filter)
      .sort({ createdAt: sortDir })
      .skip((options.page - 1) * options.size)
      .limit(options.size)
      .lean<IProjectLog[]>(),
    ProjectLogModel.countDocuments(filter),
  ]);

  return { entries, total, page: options.page, size: options.size };
}

export async function logAction(
  projectKey: string,
  action: ProjectLogAction,
  actorId: string,
  details?: Record<string, unknown>,
): Promise<void> {
  await connectDB();
  await ProjectLogModel.create({
    projectKey,
    action,
    actor: actorId,
    details: details ?? {},
  });
}
