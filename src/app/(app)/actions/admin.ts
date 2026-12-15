"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/guards";
import { OwnsNetworksError } from "@/lib/api/errors";
import { assertNotInMaintenance } from "@/lib/services/maintenance";
import * as userService from "@/lib/services/user.service";
import * as roleService from "@/lib/services/role.service";
import { setImportLimit } from "@/lib/services/backup-imports.service";
import { assertMayChangeRole, assertMayChangeUser, assertMayManageUser } from "@/lib/services/grant-limits";
import { accessRefusalOf, notFound, publicErrorMessage } from "@/lib/api/errors";
import type { AccessRefusal } from "@/lib/access-refusals";
import type { PermissionEntry } from "@/lib/api/types";

// admin.users and admin.roles hand out no more than the caller holds, and
// leave alone who (or what role) holds more: see grant-limits. A refusal of
// that kind comes back as its code (`{ refusal }`), for the page to say in its
// user's words; any other error as no more than publicErrorMessage lets out.

/** `work`'s result, or its access refusal. */
async function refusing<T>(work: () => Promise<T>, fallback: string): Promise<T | AccessRefusal> {
  try {
    return await work();
  } catch (err) {
    const refusal = accessRefusalOf(err);
    if (refusal) return refusal;
    throw new Error(publicErrorMessage(err, fallback));
  }
}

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
  return refusing(async () => {
    await assertMayChangeUser(session.userId, null, payload);
    const result = await userService.createUser(payload);
    revalidatePath("/admin/users");
    return {
      user: JSON.parse(JSON.stringify(result.user)),
      tempPassword: result.tempPassword,
      emailSent: result.emailSent,
    };
  }, "Failed to create user");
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
  return refusing(async () => {
    const checked = await assertMayChangeUser(session.userId, userId, payload);
    const user = await userService.updateUser(userId, payload, checked);
    if (!user) throw notFound("User not found");
    revalidatePath("/admin/users");
    return JSON.parse(JSON.stringify(user));
  }, "Failed to update user");
}

/** Answers the networks' names when the user owns any and so stays: Next hides a thrown error's text in production. */
export async function deleteUserAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  return refusing(async () => {
    const checked = await assertMayManageUser(session.userId, userId, "delete");
    try {
      await userService.deleteUser(userId, session.userId, checked);
    } catch (err) {
      if (err instanceof OwnsNetworksError) return { ownedNetworks: err.networks };
      throw err;
    }
    revalidatePath("/admin/users");
  }, "Failed to delete user");
}

export async function enableUserAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  return refusing(async () => {
    const checked = await assertMayManageUser(session.userId, userId, "toggle");
    await userService.setEnabled(userId, true, checked);
    revalidatePath("/admin/users");
  }, "Failed to enable user");
}

export async function disableUserAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  return refusing(async () => {
    const checked = await assertMayManageUser(session.userId, userId, "toggle");
    await userService.setEnabled(userId, false, checked);
    revalidatePath("/admin/users");
  }, "Failed to disable user");
}

export async function resetUserPasswordAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  return refusing(async () => {
    const checked = await assertMayManageUser(session.userId, userId, "reset");
    return userService.resetPassword(userId, checked);
  }, "Failed to reset password");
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
  return refusing(async () => {
    await assertMayChangeRole(session.userId, null, payload);
    const role = await roleService.createRole(payload);
    revalidatePath("/admin/roles");
    return JSON.parse(JSON.stringify(role));
  }, "Failed to create role");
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
  return refusing(async () => {
    const checked = await assertMayChangeRole(session.userId, roleId, payload);
    const role = await roleService.updateRole(roleId, payload, checked);
    if (!role) throw notFound("Role not found");
    revalidatePath("/admin/roles");
    return JSON.parse(JSON.stringify(role));
  }, "Failed to update role");
}

export async function deleteRoleAction(roleId: string) {
  const session = await requirePermission("admin.roles");
  assertNotInMaintenance();
  return refusing(async () => {
    const checked = await assertMayChangeRole(session.userId, roleId, {}, true);
    await roleService.deleteRole(roleId, checked);
    revalidatePath("/admin/roles");
  }, "Failed to delete role");
}
