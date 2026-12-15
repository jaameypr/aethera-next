import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { RoleModel } from "@/lib/db/models/role";
import { badRequest, forbidden } from "@/lib/api/errors";
import { canonicalPermissionName, hasPermission, mergePermissions } from "@/lib/permissions";
import { heldPermissions, type HeldPermissions } from "@/lib/services/permission-check";
import type { PermissionEntry } from "@/lib/api/types";

// Who manages users (admin.users) or roles (admin.roles) hands out no more
// than they hold: those are not "*" (the "Administrator" preset is admin
// access without superadmin), and must not become it. For the admin actions
// and the user and role API routes alike:
//
// - a permission newly given (to a user, directly or by a role, or to a role)
//   is one the caller holds; a wildcard only with no denial of theirs under it;
// - a user or role holding something the caller does not is not theirs to
//   change, disable, delete, or reset the password of. Their own account is.

const NOT_HELD = "You can only grant permissions you hold yourself";
const HOLDS_MORE = "This holds permissions you do not hold yourself";

/** Whether `name` is granted to `held` in full: a wildcard only with no denial of theirs under it. */
function holdsFully(held: HeldPermissions, name: string): boolean {
  if (!hasPermission(held.userPermissions, held.rolePermissions, name)) return false;
  if (name !== "*" && !name.endsWith(".*")) return true;
  const scope = name === "*" ? "" : name.slice(0, -1); // "project.*" → "project."
  return !mergePermissions(held.rolePermissions, held.userPermissions).some(
    (p) => p.allow === false && p.name.startsWith(scope),
  );
}

/** The entries of `entries` that grant something (anything but an explicit denial). */
function grants(entries: PermissionEntry[]): PermissionEntry[] {
  return entries.filter((e) => e.allow !== false);
}

function assertHolds(held: HeldPermissions, entries: PermissionEntry[], message: string): void {
  if (grants(entries).some((e) => !holdsFully(held, e.name))) throw forbidden(message);
}

async function held(actorId: string): Promise<HeldPermissions> {
  const h = await heldPermissions(actorId);
  if (!h) throw forbidden();
  return h;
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
  if (typeof id !== "string" || !mongoose.isValidObjectId(id)) throw badRequest(`Invalid ${what} id`);
  return id;
}

/** The entries the roles named grant (role names are kept lowercase). */
async function entriesOfRoles(names: string[]): Promise<PermissionEntry[]> {
  if (names.length === 0) return [];
  const roles = await RoleModel.find({ name: { $in: names.map((n) => n.toLowerCase()) } }).lean();
  return roles.flatMap((r) => r.permissions) as PermissionEntry[];
}

/** Entries of `entries` that grant what `before` did not (by name, as checked). */
function newGrants(entries: PermissionEntry[], before: PermissionEntry[]): PermissionEntry[] {
  const had = new Set(grants(before).map((e) => canonicalPermissionName(e.name)));
  return grants(entries).filter((e) => !had.has(canonicalPermissionName(e.name)));
}

/**
 * Whether `actorId` may create a user (`userId` null) or change one with
 * `patch`, or (with no roles or permissions in it) disable, delete or reset
 * the password of one. 403 otherwise; a user that does not exist is left to
 * the caller to answer.
 */
export async function assertMayManageUser(
  actorId: string,
  userId: unknown,
  patch: { roles?: unknown; permissions?: unknown } = {},
): Promise<void> {
  await connectDB();
  const actor = await held(actorId);

  let before = { roles: [] as string[], permissions: [] as PermissionEntry[] };
  if (userId !== null) {
    const id = parseId(userId, "user");
    const target = await UserModel.findById(id).select("roles permissions").lean();
    if (target) {
      before = { roles: target.roles ?? [], permissions: (target.permissions ?? []) as PermissionEntry[] };
      if (id !== actorId) {
        const holds = [...before.permissions, ...(await entriesOfRoles(before.roles))];
        assertHolds(actor, holds, HOLDS_MORE);
      }
    }
  }

  if (patch.roles != null) {
    const had = new Set(before.roles.map((r) => r.toLowerCase()));
    const added = parseRoleNames(patch.roles).filter((r) => !had.has(r.toLowerCase()));
    assertHolds(actor, await entriesOfRoles(added), NOT_HELD);
  }
  if (patch.permissions != null) {
    assertHolds(actor, newGrants(parseEntries(patch.permissions), before.permissions), NOT_HELD);
  }
}

/**
 * Whether `actorId` may create a role (`roleId` null) with `permissions`, or
 * change (to them, if given) or delete one. 403 otherwise; a role that does
 * not exist is left to the caller to answer.
 */
export async function assertMayManageRole(
  actorId: string,
  roleId: unknown,
  permissions?: unknown,
): Promise<void> {
  await connectDB();
  const actor = await held(actorId);

  let before: PermissionEntry[] = [];
  if (roleId !== null) {
    const role = await RoleModel.findById(parseId(roleId, "role")).lean();
    if (role) {
      before = role.permissions as PermissionEntry[];
      assertHolds(actor, before, HOLDS_MORE);
    }
  }

  if (permissions != null) {
    assertHolds(actor, newGrants(parseEntries(permissions), before), NOT_HELD);
  }
}
