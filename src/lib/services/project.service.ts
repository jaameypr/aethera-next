import "server-only";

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
import { badRequest, conflict, forbidden, notFound } from "@/lib/api/errors";
import { UserModel } from "@/lib/db/models/user";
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

/** Auto-grant server-level permissions across all servers in a project for a given role. */
async function grantServerPermissionsForRole(
  projectKey: string,
  userId: string,
  role: ProjectMemberRole,
): Promise<void> {
  const perms = ROLE_SERVER_PERMISSIONS[role] ?? [];
  if (perms.length === 0) return;

  const servers = await ServerModel.find({ projectKey }).select("_id").lean();
  for (const server of servers) {
    const sid = server._id.toString();
    const existing = await ServerModel.findOne({ _id: sid, "access.userId": userId });
    if (existing) {
      await ServerModel.updateOne(
        { _id: sid, "access.userId": userId },
        { $set: { "access.$.permissions": perms } },
      );
    } else {
      await ServerModel.updateOne(
        { _id: sid },
        { $push: { access: { userId, permissions: perms } } },
      );
    }
  }
}

/** Remove a user's server-level access from all servers in a project. */
async function revokeServerPermissionsForProject(
  projectKey: string,
  userId: string,
): Promise<void> {
  await ServerModel.updateMany(
    { projectKey },
    { $pull: { access: { userId } } },
  );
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
async function assertMayCreateProject(userId: string): Promise<void> {
  const held = await heldPermissions(userId);
  const entry = held && decidingPermission(held.userPermissions, held.rolePermissions, "project.create");
  if (!entry?.allow) throw forbidden("Insufficient permissions");

  // A limit is named on the entry itself; a wildcard that grants it names none.
  if (entry.name !== "project.create" || entry.value == null) return;
  const limit = parseInt(String(entry.value), 10);
  if (isNaN(limit) || limit <= 0) return;
  const existingCount = await ProjectModel.countDocuments({ owner: userId });
  if (existingCount >= limit) {
    throw forbidden(`Project limit reached (${limit})`);
  }
}

export async function createProject(data: {
  name: string;
  key: string;
  owner: string;
}): Promise<IProject> {
  await connectDB();

  // Who may, before anything about the request is answered.
  await assertMayCreateProject(data.owner);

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

export async function addMember(
  projectKey: string,
  userId: string,
  role: ProjectMemberRole,
): Promise<void> {
  await connectDB();

  const project = await ProjectModel.findOne({ key: projectKey });
  if (!project) throw notFound(`Project "${projectKey}" not found`);

  const alreadyMember = project.members.some(
    (m) => m.userId.toString() === userId,
  );
  if (alreadyMember || project.owner.toString() === userId) {
    throw conflict("User is already a member of this project");
  }

  // Only while they are not in it yet: two adds at once make one member.
  const added = await ProjectModel.updateOne(
    { key: projectKey, owner: { $ne: userId }, "members.userId": { $ne: userId } },
    { $push: { members: { userId, role } } },
  );
  if (added.modifiedCount === 0) {
    throw conflict("User is already a member of this project");
  }

  // Auto-grant server permissions based on role
  await grantServerPermissionsForRole(projectKey, userId, role);
}

export async function updateMemberRole(
  projectKey: string,
  userId: string,
  role: ProjectMemberRole,
): Promise<void> {
  await connectDB();

  const result = await ProjectModel.updateOne(
    { key: projectKey, "members.userId": userId },
    { $set: { "members.$.role": role } },
  );

  if (result.matchedCount === 0) {
    throw notFound("Member not found in project");
  }

  // Re-apply server permissions for new role
  await revokeServerPermissionsForProject(projectKey, userId);
  await grantServerPermissionsForRole(projectKey, userId, role);
}

export async function removeMember(
  projectKey: string,
  userId: string,
): Promise<void> {
  await connectDB();

  const result = await ProjectModel.updateOne(
    { key: projectKey },
    { $pull: { members: { userId } } },
  );

  if (result.matchedCount === 0) {
    throw notFound(`Project "${projectKey}" not found`);
  }

  // Revoke all server-level permissions in this project
  await revokeServerPermissionsForProject(projectKey, userId);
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
