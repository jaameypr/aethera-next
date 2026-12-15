import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ProjectModel, type IProject } from "@/lib/db/models/project";
import { UserModel } from "@/lib/db/models/user";
import { ServerModel } from "@/lib/db/models/server";
import { AccessRefusalError, forbidden } from "@/lib/api/errors";
import { canonicalObjectId } from "@/lib/db/object-id";

export type ProjectRole = "owner" | "admin" | "manager" | "viewer";

/** The roles a member can be given ("member" is an old name of manager, given no more). */
export type AssignableProjectRole = "admin" | "manager" | "viewer";
const ASSIGNABLE_ROLES: readonly string[] = ["admin", "manager", "viewer"] satisfies AssignableProjectRole[];

/** Who is above whom in a project. */
const RANK: Record<ProjectRole, number> = { viewer: 1, manager: 2, admin: 3, owner: 4 };

/** The owner and the members of a project. */
type People = Pick<IProject, "owner" | "members">;

async function readPeople(projectKey: unknown): Promise<People | null> {
  // A key that is not text would be read as a query by the database, and find
  // some other project.
  if (typeof projectKey !== "string") return null;

  await connectDB();
  return ProjectModel.findOne({ key: projectKey }).select("owner members").lean<People>();
}

/**
 * What a user is in a project, and the role as it is stored ("member", an old
 * name of manager, included; null for the owner). Null if they are not in it.
 */
function placeIn(project: People | null, userId: string): { role: ProjectRole; stored: string | null } | null {
  if (!project) return null;
  if (project.owner.toString() === userId) return { role: "owner", stored: null };

  const member = project.members.find((m) => m.userId.toString() === userId);
  if (!member) return null;
  const role = member.role === "admin" || member.role === "viewer" ? member.role : "manager";
  return { role, stored: member.role ?? null };
}

/** What a user is in a project, or null if they are not in it (or it does not exist). */
export async function resolveProjectRole(
  projectKey: string,
  userId: string,
): Promise<ProjectRole | null> {
  if (typeof userId !== "string") return null;
  return placeIn(await readPeople(projectKey), userId)?.role ?? null;
}

/**
 * Passes for the project's owner and its admins: the ones who decide what
 * runs in the project and with how much RAM and CPU. Everyone else gets 403,
 * also for a project that does not exist.
 */
export async function assertProjectAdmin(projectKey: string, userId: string): Promise<void> {
  const role = await resolveProjectRole(projectKey, userId);
  if (role !== "owner" && role !== "admin") throw forbidden();
}

/**
 * Who may manage a project's members: its owner and its admins (403 for
 * everyone else, also for a project that does not exist). What they are in it.
 */
function memberManager(project: People | null, actorId: string): "owner" | "admin" {
  const role = placeIn(project, actorId)?.role;
  if (role !== "owner" && role !== "admin") {
    throw new AccessRefusalError(403, "Only the project's owner and its admins change its members", "MEMBERS_DENIED");
  }
  return role;
}

const ownerOnly = () =>
  new AccessRefusalError(403, "Only the project's owner makes, changes and removes its admins", "MEMBER_OWNER_ONLY");

function parseRole(role: unknown): AssignableProjectRole {
  if (typeof role !== "string" || !ASSIGNABLE_ROLES.includes(role)) {
    throw new AccessRefusalError(400, "Invalid role", "UNKNOWN_MEMBER_ROLE");
  }
  return role as AssignableProjectRole;
}

function parseUserId(userId: unknown): string {
  const id = canonicalObjectId(userId);
  if (!id) throw new AccessRefusalError(400, "Invalid user id", "NO_SUCH_ACCOUNT");
  return id;
}

/**
 * A member change as checked: whose, the role they get, the conditions on the
 * project document under which it was checked (the caller still is what they
 * were, the member still has the role they had: the write is conditioned on
 * them), and who hands out the role's server permissions: null for the owner,
 * else the admin, who gives on each server no more than they hold there.
 */
export interface CheckedMemberChange {
  userId: string;
  role?: AssignableProjectRole;
  seen: Record<string, unknown>[];
  grantor: string | null;
}

/** The project document still has `actorId` as the owner, or as an admin. */
function actorAsSeen(actor: "owner" | "admin", actorId: string): Record<string, unknown> {
  const id = new mongoose.Types.ObjectId(actorId);
  return actor === "owner" ? { owner: id } : { members: { $elemMatch: { userId: id, role: "admin" } } };
}

/** The role `actor` may give: only one below their own (the owner makes admins; admins managers and viewers). */
function assertMayGive(actor: "owner" | "admin", role: unknown): AssignableProjectRole {
  const parsed = parseRole(role);
  if (RANK[parsed] >= RANK[actor]) throw ownerOnly();
  return parsed;
}

/**
 * Whether `actorId` may add `userId` to the project as `role`, and the two as
 * checked. The owner and the admins add, each a role below their own; the new
 * member is an existing, enabled account not in the project yet.
 */
export async function assertMayAddMember(
  projectKey: string,
  actorId: string,
  userId: unknown,
  role: unknown,
): Promise<CheckedMemberChange & { role: AssignableProjectRole }> {
  const project = await readPeople(projectKey);
  const actor = memberManager(project, actorId);
  const given = assertMayGive(actor, role);
  const target = parseUserId(userId);

  if (placeIn(project, target) !== null) {
    throw new AccessRefusalError(409, "User is already a member of this project", "ALREADY_MEMBER");
  }
  const account = await UserModel.findById(target).select("enabled").lean();
  // A disabled account is not told apart from none.
  if (!account || account.enabled === false) throw new AccessRefusalError(404, "User not found", "NO_SUCH_ACCOUNT");

  return {
    userId: target,
    role: given,
    seen: [actorAsSeen(actor, actorId)],
    grantor: actor === "owner" ? null : canonicalObjectId(actorId),
  };
}

/**
 * Whether `actorId` may change (to `role`) or remove the member `userId`, and
 * the two as checked. The owner and the admins do, each for members below
 * them only: an admin is the owner's to change, and the owner is no member,
 * so no one changes or removes them (nor can an admin lock the owner out).
 *
 * One read of the project says who both are, and what the write must still
 * find: the member as they were when they were compared with the caller.
 */
export async function assertMayChangeMember(
  projectKey: string,
  actorId: string,
  userId: unknown,
  role?: unknown,
): Promise<CheckedMemberChange> {
  const project = await readPeople(projectKey);
  const actor = memberManager(project, actorId);
  const target = parseUserId(userId);

  const current = placeIn(project, target);
  if (current === null) throw new AccessRefusalError(404, "Member not found in project", "NOT_A_MEMBER");
  if (RANK[current.role] >= RANK[actor]) throw ownerOnly();

  const checked: CheckedMemberChange = {
    userId: target,
    seen: [
      actorAsSeen(actor, actorId),
      { members: { $elemMatch: { userId: new mongoose.Types.ObjectId(target), role: current.stored } } },
    ],
    grantor: actor === "owner" ? null : canonicalObjectId(actorId),
  };
  if (role === undefined) return checked;
  return { ...checked, role: assertMayGive(actor, role) };
}

/**
 * Who may look up accounts by name (to add them to a project or a server):
 * the owner or an admin of some project, or who may change some server's
 * access (server.settings on it).
 */
export async function mayAddPeople(userId: string): Promise<boolean> {
  const canonical = canonicalObjectId(userId);
  if (!canonical) return false;
  await connectDB();
  const id = new mongoose.Types.ObjectId(canonical);

  if (await ProjectModel.exists({ $or: [{ owner: id }, { members: { $elemMatch: { userId: id, role: "admin" } } }] })) {
    return true;
  }
  return !!(await ServerModel.exists({ access: { $elemMatch: { userId: id, permissions: "server.settings" } } }));
}
