import "server-only";

import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { RoleModel } from "@/lib/db/models/role";
import { hasPermission } from "@/lib/permissions";
import type { PermissionEntry } from "@/lib/api/types";

/** What a user holds: their own entries, and those of their roles. */
export interface HeldPermissions {
  userPermissions: PermissionEntry[];
  rolePermissions: PermissionEntry[];
}

/** A role as the checks read it. */
export interface RoleRecord {
  _id: unknown;
  name: string;
  permissions?: PermissionEntry[];
  updatedAt?: Date;
  __v?: number;
}

/**
 * The roles of these names (or every role), in the order their entries count
 * in: by name. Within the roles a later entry wins (see permissions), so
 * whoever decides by roles reads them here: in the order the database finds
 * them in, two checks of one user could answer differently.
 */
export async function rolesInOrder(names?: string[]): Promise<RoleRecord[]> {
  await connectDB();
  return RoleModel.find(names ? { name: { $in: names } } : {})
    .sort({ name: 1 })
    .select("name permissions updatedAt __v")
    .lean<RoleRecord[]>();
}

/**
 * The permissions `userId` holds, or null when there is no such user, or their
 * account is disabled. For a session, with the `epoch` its token carries: null
 * also once it is over (see auth/account).
 */
export async function heldPermissions(userId: string, epoch?: number): Promise<HeldPermissions | null> {
  await connectDB();

  const user = await UserModel.findById(userId).select("roles permissions enabled sessionEpoch").lean();
  if (!user || user.enabled === false) return null;
  if (epoch !== undefined && epoch !== (user.sessionEpoch ?? 0)) return null;

  const roles = await rolesInOrder(user.roles ?? []);
  return {
    userPermissions: (user.permissions ?? []) as PermissionEntry[],
    rolePermissions: roles.flatMap((r) => r.permissions ?? []),
  };
}

/**
 * Check whether a user holds a specific permission (via roles or direct
 * grants). A disabled account holds none.
 */
export async function checkPermission(
  userId: string,
  permission: string,
): Promise<boolean> {
  const held = await heldPermissions(userId);
  if (!held) return false;

  return hasPermission(held.userPermissions, held.rolePermissions, permission);
}
