import "server-only";

import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { RoleModel } from "@/lib/db/models/role";
import { AccessRefusalError, badRequest, forbidden } from "@/lib/api/errors";
import { canonicalObjectId } from "@/lib/db/object-id";
import { gainsNotHeld, heldWith, holdsMoreThan, NOTHING, type Held } from "@/lib/grant-rules";
import type { PermissionEntry } from "@/lib/api/types";

// Who manages users (admin.users) or roles (admin.roles) hands out no more
// than they hold: those are not "*" (the "Administrator" preset is admin
// access without superadmin), and must not become it. For the admin actions
// and the user and role API routes alike (see grant-rules for how a change is
// read):
//
// - whatever a change newly allows someone (a permission given, a denial or a
//   role with one taken away, a looser limit; to a role: to it and to each of
//   its holders) is something the caller holds in full. Also on their own
//   account: no one lifts their own denials or limits.
// - a user (or role, or a role's holder) allowed something the caller does
//   not hold is not theirs to change, disable, delete or reset the password
//   of. Their own account is, short of enabling or disabling it.
// - only roles that exist are given; a role users hold keeps its name.
//
// Each check returns the version of the record it read (`updatedAt`): the
// write goes through only while the record is still that one.

/** The version of a record a check read: its write is conditioned on it. */
export interface Checked {
  updatedAt: Date | null;
}

const NOT_HELD = "You can only grant permissions you hold yourself";
const HOLDS_MORE = "This holds permissions you do not hold yourself";

const notHeld = () => new AccessRefusalError(403, NOT_HELD, "GRANT_NOT_HELD");
const holdsMore = () => new AccessRefusalError(403, HOLDS_MORE, "HOLDS_MORE");

/** Every role, by name, with its entries: in the database's order, as the guards read them. */
async function allRoles(): Promise<Map<string, PermissionEntry[]>> {
  const roles = await RoleModel.find().select("name permissions").lean();
  return new Map(roles.map((r) => [r.name, (r.permissions ?? []) as PermissionEntry[]]));
}

interface UserRecord {
  _id: unknown;
  roles?: string[];
  permissions?: PermissionEntry[];
  updatedAt?: Date;
}

function heldBy(user: UserRecord, roles: ReadonlyMap<string, PermissionEntry[]>): Held {
  return heldWith((user.permissions ?? []) as PermissionEntry[], user.roles ?? [], roles);
}

async function actorHeld(actorId: string, roles: ReadonlyMap<string, PermissionEntry[]>): Promise<Held> {
  const id = canonicalObjectId(actorId);
  const actor = id ? await UserModel.findById(id).select("roles permissions").lean<UserRecord>() : null;
  if (!actor) throw forbidden();
  return heldBy(actor, roles);
}

/** Permission entries as a client sent them: a list of entries with a name. */
function parseEntries(entries: unknown): PermissionEntry[] {
  if (!Array.isArray(entries) || entries.some((e) => !e || typeof e !== "object" || typeof e.name !== "string")) {
    throw badRequest("Invalid permissions");
  }
  return entries as PermissionEntry[];
}

function parseRoleNames(roles: unknown): string[] {
  if (!Array.isArray(roles) || roles.some((r) => typeof r !== "string")) throw badRequest("Invalid roles");
  return roles as string[];
}

function parseId(id: unknown, what: string): string {
  const canonical = canonicalObjectId(id);
  if (!canonical) throw badRequest(`Invalid ${what} id`);
  return canonical;
}

/**
 * Whether `actorId` may create a user (`userId` null) or change one with
 * `patch` (its roles, permissions, enabled). 403 otherwise (with a refusal
 * code); a user that does not exist is left to the caller to answer.
 */
export async function assertMayChangeUser(
  actorId: string,
  userId: unknown,
  patch: { roles?: unknown; permissions?: unknown; enabled?: unknown } = {},
): Promise<Checked> {
  await connectDB();
  const roles = await allRoles();
  const actor = await actorHeld(actorId, roles);

  let target: UserRecord | null = null;
  if (userId !== null) {
    const id = parseId(userId, "user");
    target = await UserModel.findById(id).select("roles permissions enabled updatedAt").lean<UserRecord & { enabled?: boolean }>();
    if (!target) return { updatedAt: null };
    const self = id === canonicalObjectId(actorId);
    if (!self && holdsMoreThan(heldBy(target, roles), actor)) throw holdsMore();
    if (self && patch.enabled !== undefined && patch.enabled !== (target as { enabled?: boolean }).enabled) {
      throw new AccessRefusalError(403, "You cannot enable or disable your own account", "OWN_ACCOUNT");
    }
  }

  const beforeRoles = target?.roles ?? [];
  const afterRoles = patch.roles != null ? parseRoleNames(patch.roles) : beforeRoles;
  const had = new Set(beforeRoles);
  if (afterRoles.some((name) => !had.has(name) && !roles.has(name))) {
    throw new AccessRefusalError(400, "There is no role of that name", "UNKNOWN_ROLE");
  }
  const afterPermissions = patch.permissions != null ? parseEntries(patch.permissions) : (target?.permissions ?? []);

  const before = target ? heldBy(target, roles) : NOTHING;
  const after = heldWith(afterPermissions, afterRoles, roles);
  if (gainsNotHeld(actor, before, after).length > 0) throw notHeld();

  return { updatedAt: target?.updatedAt ?? null };
}

/**
 * Whether `actorId` may disable or enable (`toggle`), delete, or reset the
 * password of `userId`: not of someone allowed more than they hold; their own
 * account short of enabling or disabling it.
 */
export async function assertMayManageUser(
  actorId: string,
  userId: unknown,
  what: "toggle" | "delete" | "reset",
): Promise<Checked> {
  await connectDB();
  const roles = await allRoles();
  const actor = await actorHeld(actorId, roles);
  const id = parseId(userId, "user");
  const target = await UserModel.findById(id).select("roles permissions updatedAt").lean<UserRecord>();
  if (!target) return { updatedAt: null };

  if (id === canonicalObjectId(actorId)) {
    if (what === "toggle") {
      throw new AccessRefusalError(403, "You cannot enable or disable your own account", "OWN_ACCOUNT");
    }
  } else if (holdsMoreThan(heldBy(target, roles), actor)) {
    throw holdsMore();
  }
  return { updatedAt: target.updatedAt ?? null };
}

/**
 * Whether `actorId` may create a role (`roleId` null), change it (`patch`:
 * its name, its permissions) or delete it (`remove`). The role and every user
 * holding it (or, created or renamed, holding its name already) must be the
 * caller's to change, and what the change newly allows the role or any of
 * them must be held by the caller in full. A role users hold keeps its name.
 * 403 otherwise; a role that does not exist is left to the caller to answer.
 */
export async function assertMayChangeRole(
  actorId: string,
  roleId: unknown,
  patch: { name?: unknown; permissions?: unknown } = {},
  remove = false,
): Promise<Checked> {
  await connectDB();
  const roles = await allRoles();
  const actor = await actorHeld(actorId, roles);

  let current: { name: string; permissions: PermissionEntry[]; updatedAt?: Date } | null = null;
  if (roleId !== null) {
    current = await RoleModel.findById(parseId(roleId, "role")).select("name permissions updatedAt").lean();
    if (!current) return { updatedAt: null };
  }

  // The name as the role service stores it.
  if (patch.name !== undefined && typeof patch.name !== "string") throw badRequest("Invalid role name");
  const name = patch.name?.toLowerCase();
  const newName = current ? (name !== undefined && name !== current.name ? name : undefined) : name;
  const permissions = remove
    ? []
    : patch.permissions != null
      ? parseEntries(patch.permissions)
      : (current?.permissions ?? []);

  // The role by itself: what it allows now, and what the change gives it.
  const roleNow: Held = { userPermissions: [], rolePermissions: current?.permissions ?? [] };
  if (current && holdsMoreThan(roleNow, actor)) throw holdsMore();
  if (gainsNotHeld(actor, roleNow, { userPermissions: [], rolePermissions: permissions }).length > 0) throw notHeld();

  // Its holders: those of its name now, and of the name it is given.
  const names = [current?.name, newName].filter((n): n is string => !!n);
  const holders = names.length
    ? await UserModel.find({ roles: { $in: names } }).select("roles permissions").lean<UserRecord[]>()
    : [];
  if (current && newName !== undefined && holders.some((u) => (u.roles ?? []).includes(current.name))) {
    throw new AccessRefusalError(409, "This role is assigned to users, so it cannot be renamed", "ROLE_IN_USE");
  }

  // Every role as it would be: one changed in place keeps its place in the order.
  const after = new Map(roles);
  if (current && (remove || newName !== undefined)) after.delete(current.name);
  const nameAfter = remove ? undefined : (newName ?? current?.name);
  if (nameAfter) after.set(nameAfter, permissions);
  const self = canonicalObjectId(actorId);
  for (const holder of holders) {
    const before = heldBy(holder, roles);
    if (String(holder._id) !== self && holdsMoreThan(before, actor)) throw holdsMore();
    if (gainsNotHeld(actor, before, heldBy(holder, after)).length > 0) throw notHeld();
  }

  return { updatedAt: current?.updatedAt ?? null };
}

/**
 * What the admin pages offer `actorId`, by the rules above: the users they
 * may change (themselves included), the roles they may give (every one the
 * caller holds in full) and the roles they may change. The server checks each
 * change again; this only keeps the pages from offering what it refuses.
 */
export async function adminOffer(actorId: string): Promise<{
  selfId: string;
  users: string[];
  givableRoles: string[];
  roles: string[];
}> {
  await connectDB();
  const roles = await allRoles();
  const actor = await actorHeld(actorId, roles);
  const selfId = canonicalObjectId(actorId) ?? "";

  const [users, roleDocs] = await Promise.all([
    UserModel.find().select("roles permissions").lean<UserRecord[]>(),
    RoleModel.find().select("name permissions").lean(),
  ]);
  const mayChange = (u: UserRecord) => String(u._id) === selfId || !holdsMoreThan(heldBy(u, roles), actor);
  const alone = (perms: PermissionEntry[]): Held => ({ userPermissions: [], rolePermissions: perms });

  return {
    selfId,
    users: users.filter(mayChange).map((u) => String(u._id)),
    givableRoles: roleDocs
      .filter((r) => gainsNotHeld(actor, NOTHING, alone((r.permissions ?? []) as PermissionEntry[])).length === 0)
      .map((r) => r.name),
    roles: roleDocs
      .filter(
        (r) =>
          !holdsMoreThan(alone((r.permissions ?? []) as PermissionEntry[]), actor) &&
          users.filter((u) => (u.roles ?? []).includes(r.name)).every(mayChange),
      )
      .map((r) => String(r._id)),
  };
}
