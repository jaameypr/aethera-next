"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/guards";
import { OwnsNetworksError } from "@/lib/api/errors";
import { assertNotInMaintenance } from "@/lib/services/maintenance";
import * as userService from "@/lib/services/user.service";
import * as roleService from "@/lib/services/role.service";
import type { PermissionEntry } from "@/lib/api/types";

// User actions
export async function createUserAction(payload: {
  username: string;
  email?: string;
  password?: string;
  enabled?: boolean;
  roles?: string[];
  permissions?: PermissionEntry[];
}) {
  await requirePermission("admin.users");
  assertNotInMaintenance();
  const result = await userService.createUser(payload);
  revalidatePath("/admin/users");
  return {
    user: JSON.parse(JSON.stringify(result.user)),
    tempPassword: result.tempPassword,
    emailSent: result.emailSent,
  };
}

export async function updateUserAction(
  userId: string,
  payload: {
    username?: string;
    email?: string;
    enabled?: boolean;
    roles?: string[];
    permissions?: PermissionEntry[];
  },
) {
  await requirePermission("admin.users");
  assertNotInMaintenance();
  const user = await userService.updateUser(userId, payload);
  revalidatePath("/admin/users");
  return JSON.parse(JSON.stringify(user));
}

/** Answers the networks' names when the user owns any and so stays: Next hides a thrown error's text in production. */
export async function deleteUserAction(userId: string): Promise<{ ownedNetworks: string[] } | undefined> {
  await requirePermission("admin.users");
  assertNotInMaintenance();
  try {
    await userService.deleteUser(userId);
  } catch (err) {
    if (err instanceof OwnsNetworksError) return { ownedNetworks: err.networks };
    throw err;
  }
  revalidatePath("/admin/users");
}

export async function enableUserAction(userId: string) {
  await requirePermission("admin.users");
  assertNotInMaintenance();
  await userService.setEnabled(userId, true);
  revalidatePath("/admin/users");
}

export async function disableUserAction(userId: string) {
  await requirePermission("admin.users");
  assertNotInMaintenance();
  await userService.setEnabled(userId, false);
  revalidatePath("/admin/users");
}

export async function resetUserPasswordAction(userId: string) {
  await requirePermission("admin.users");
  assertNotInMaintenance();
  const result = await userService.resetPassword(userId);
  return result;
}

// Role actions
export async function createRoleAction(payload: {
  name: string;
  description?: string;
  permissions: PermissionEntry[];
}) {
  await requirePermission("admin.roles");
  assertNotInMaintenance();
  const role = await roleService.createRole(payload);
  revalidatePath("/admin/roles");
  return JSON.parse(JSON.stringify(role));
}

export async function updateRoleAction(
  roleId: string,
  payload: {
    name?: string;
    description?: string;
    permissions?: PermissionEntry[];
  },
) {
  await requirePermission("admin.roles");
  assertNotInMaintenance();
  const role = await roleService.updateRole(roleId, payload);
  revalidatePath("/admin/roles");
  return JSON.parse(JSON.stringify(role));
}

export async function deleteRoleAction(roleId: string) {
  await requirePermission("admin.roles");
  assertNotInMaintenance();
  await roleService.deleteRole(roleId);
  revalidatePath("/admin/roles");
}
