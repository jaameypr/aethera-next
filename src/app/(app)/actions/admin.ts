"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/guards";
import { assertNotInMaintenance } from "@/lib/services/maintenance";
import * as userService from "@/lib/services/user.service";
import * as roleService from "@/lib/services/role.service";
import { setImportLimit } from "@/lib/services/backup-imports.service";
import { assertMayManageRole, assertMayManageUser } from "@/lib/services/grant-limits";
import type { PermissionEntry } from "@/lib/api/types";

// admin.users and admin.roles hand out no more than the caller holds, and
// leave alone who (or what role) holds more: see grant-limits.

// User actions
export async function createUserAction(payload: {
  username: string;
  email?: string;
  password?: string;
  enabled?: boolean;
  roles?: string[];
  permissions?: PermissionEntry[];
}) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  await assertMayManageUser(session.userId, null, payload);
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
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  await assertMayManageUser(session.userId, userId, payload);
  const user = await userService.updateUser(userId, payload);
  revalidatePath("/admin/users");
  return JSON.parse(JSON.stringify(user));
}

export async function deleteUserAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  await assertMayManageUser(session.userId, userId);
  await userService.deleteUser(userId);
  revalidatePath("/admin/users");
}

export async function enableUserAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  await assertMayManageUser(session.userId, userId);
  await userService.setEnabled(userId, true);
  revalidatePath("/admin/users");
}

export async function disableUserAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  await assertMayManageUser(session.userId, userId);
  await userService.setEnabled(userId, false);
  revalidatePath("/admin/users");
}

export async function resetUserPasswordAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  await assertMayManageUser(session.userId, userId);
  const result = await userService.resetPassword(userId);
  return result;
}

/** Sets the most each user may import in all, in bytes (0: no imports). A panel setting: admin.system. */
export async function setImportLimitAction(bytes: number) {
  await requirePermission("admin.system");
  assertNotInMaintenance();
  const limit = await setImportLimit(bytes);
  revalidatePath("/admin/users");
  return limit;
}

// Role actions
export async function createRoleAction(payload: {
  name: string;
  description?: string;
  permissions: PermissionEntry[];
}) {
  const session = await requirePermission("admin.roles");
  assertNotInMaintenance();
  await assertMayManageRole(session.userId, null, payload.permissions ?? []);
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
  const session = await requirePermission("admin.roles");
  assertNotInMaintenance();
  await assertMayManageRole(session.userId, roleId, payload.permissions);
  const role = await roleService.updateRole(roleId, payload);
  revalidatePath("/admin/roles");
  return JSON.parse(JSON.stringify(role));
}

export async function deleteRoleAction(roleId: string) {
  const session = await requirePermission("admin.roles");
  assertNotInMaintenance();
  await assertMayManageRole(session.userId, roleId);
  await roleService.deleteRole(roleId);
  revalidatePath("/admin/roles");
}
