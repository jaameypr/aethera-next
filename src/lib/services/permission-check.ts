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

/** The permissions `userId` holds, or null when there is no such user. */
export async function heldPermissions(userId: string): Promise<HeldPermissions | null> {
  await connectDB();

  const user = await UserModel.findById(userId).select("roles permissions").lean();
  if (!user) return null;

  const roleDocs = await RoleModel.find({ name: { $in: user.roles ?? [] } }).lean();
  return {
    userPermissions: (user.permissions ?? []) as PermissionEntry[],
    rolePermissions: roleDocs.flatMap((r) => r.permissions) as PermissionEntry[],
  };
}

/**
 * Check whether a user holds a specific permission (via roles or direct grants).
 */
export async function checkPermission(
  userId: string,
  permission: string,
): Promise<boolean> {
  const held = await heldPermissions(userId);
  if (!held) return false;

  return hasPermission(held.userPermissions, held.rolePermissions, permission);
}
