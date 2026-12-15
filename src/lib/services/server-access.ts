import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ProjectModel } from "@/lib/db/models/project";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { UserModel } from "@/lib/db/models/user";
import { badRequest, forbidden, notFound } from "@/lib/api/errors";

/** The permissions a server's access list can hold. */
export const SERVER_PERMISSIONS: readonly string[] = [
  "server.start",
  "server.stop",
  "server.console",
  "server.files",
  "server.backups",
  "server.settings",
];

/**
 * Whether `actorId` may change `userId`'s entry in the server's access list
 * (give one with `permissions`, change it to them, or, without them, take it
 * away), and the two as checked. It takes server.settings on the server, or
 * owning its project. Who is not the owner hands out no more than they hold:
 *
 * - only permissions a server knows, and of them only those they hold on it;
 * - not to or from someone who holds more on it than they do;
 * - not to or from the project's owner or its admins: the owner's to change,
 *   as their roles are (see assertMayChangeMember).
 *
 * `newEntry`: a grant, which is for an existing, enabled account.
 */
export async function assertMayChangeServerAccess(
  server: IServer,
  actorId: string,
  userId: unknown,
  permissions?: unknown,
  newEntry = false,
): Promise<{ userId: string; permissions?: string[] }> {
  await connectDB();
  const project = await ProjectModel.findOne({ key: server.projectKey }).select("owner members").lean();
  if (!project) throw notFound("Project not found");

  const isOwner = project.owner.toString() === actorId;
  const actorHolds = server.access?.find((a) => a.userId.toString() === actorId)?.permissions ?? [];
  if (!isOwner && !actorHolds.includes("server.settings")) throw forbidden("Permission denied");

  if (typeof userId !== "string" || !mongoose.isValidObjectId(userId)) throw badRequest("Invalid user id");
  let wanted: string[] | undefined;
  if (permissions !== undefined) {
    if (!Array.isArray(permissions) || permissions.some((p) => typeof p !== "string" || !SERVER_PERMISSIONS.includes(p))) {
      throw badRequest("Unknown permission");
    }
    wanted = [...new Set(permissions as string[])];
  }

  if (!isOwner) {
    const targetIsAdmin = project.members.some((m) => m.userId.toString() === userId && m.role === "admin");
    const targetHolds = server.access?.find((a) => a.userId.toString() === userId)?.permissions ?? [];
    const beyond = (list: string[]) => list.some((p) => !actorHolds.includes(p));
    if (project.owner.toString() === userId || targetIsAdmin || beyond(targetHolds) || (wanted && beyond(wanted))) {
      throw forbidden("Permission denied");
    }
  }

  if (newEntry) {
    const account = await UserModel.findById(userId).select("enabled").lean();
    // A disabled account is not told apart from none.
    if (!account || account.enabled === false) throw notFound("User not found");
  }

  return { userId, permissions: wanted };
}

/**
 * Check whether a user may access a server at all (read-level gate).
 * Access is granted when the user is the project owner, a project member,
 * or listed in the server-level access array.
 */
export async function canAccessServer(
  server: IServer,
  userId: string,
): Promise<boolean> {
  // Server-level access
  if (server.access?.some((a) => a.userId.toString() === userId)) {
    return true;
  }

  // Project-level access
  await connectDB();
  const project = await ProjectModel.findOne({
    key: server.projectKey,
  }).lean();
  if (!project) return false;

  return (
    project.owner.toString() === userId ||
    project.members.some((m) => m.userId.toString() === userId)
  );
}

/**
 * What canAccessServer lets `userId` open, as lists, for a page that links to
 * servers it does not read one by one: the keys of the projects they own or
 * are a member of (every server in them), and the ids of the servers they are
 * listed on by a server-level grant.
 */
export async function serversOpenTo(userId: string): Promise<{ projects: string[]; servers: string[] }> {
  await connectDB();
  const [projects, granted] = await Promise.all([
    ProjectModel.find({ $or: [{ owner: userId }, { "members.userId": userId }] }).select("key").lean(),
    ServerModel.find({ "access.userId": userId }).select("_id").lean(),
  ]);
  return { projects: projects.map((p) => p.key), servers: granted.map((s) => String(s._id)) };
}

/**
 * Return the calling user's effective context for a server:
 * - isOwner: true when the user owns the project (all operations allowed)
 * - permissions: the permission list from their server.access entry, or []
 *
 * Use this in server components to gate tab visibility without a full DB
 * round-trip per permission check.
 */
export async function getServerUserContext(
  server: IServer,
  userId: string,
): Promise<{ isOwner: boolean; permissions: string[] }> {
  await connectDB();
  const project = await ProjectModel.findOne({ key: server.projectKey })
    .select("owner")
    .lean();

  if (!project) return { isOwner: false, permissions: [] };

  if (project.owner.toString() === userId) {
    return { isOwner: true, permissions: [] };
  }

  const entry = server.access?.find((a) => a.userId.toString() === userId);
  return { isOwner: false, permissions: entry?.permissions ?? [] };
}

/**
 * Assert that a user holds a specific operation permission on a server.
 * The project owner is always permitted. For all others, the check is
 * based solely on their entry in server.access — the canonical per-server
 * permission record populated when members are added and servers are created.
 * Throws if permission is denied.
 */
export async function assertServerPermission(
  server: IServer,
  userId: string,
  permission: string,
): Promise<void> {
  await connectDB();
  const project = await ProjectModel.findOne({ key: server.projectKey })
    .select("owner")
    .lean();

  if (!project) throw notFound("Project not found");

  // Project owner always has full access
  if (project.owner.toString() === userId) return;

  // For all others, check their explicit server.access entry
  const entry = server.access?.find((a) => a.userId.toString() === userId);
  if (entry?.permissions.includes(permission)) return;

  throw forbidden("Permission denied");
}
