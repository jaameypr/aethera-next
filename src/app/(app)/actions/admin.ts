"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { requirePermission } from "@/lib/auth/guards";
import { goOnAfterNewPassword } from "@/lib/auth/sessions";
import { OwnsNetworksError } from "@/lib/api/errors";
import { assertNotInMaintenance } from "@/lib/services/maintenance";
import * as userService from "@/lib/services/user.service";
import * as roleService from "@/lib/services/role.service";
import { setImportLimit } from "@/lib/services/backup-imports.service";
import { assertMayChangeRole, assertMayChangeUser, assertMayManageUser } from "@/lib/services/grant-limits";
import { changingAccounts } from "@/lib/services/access-turns";
import { accessRefusalOf, notFound, publicErrorMessage } from "@/lib/api/errors";
import type { AccessRefusal } from "@/lib/access-refusals";
import type { PermissionEntry } from "@/lib/api/types";

// admin.users and admin.roles hand out no more than the caller holds, and
// leave alone who (or what role) holds more: see grant-limits. A refusal of
// that kind comes back as its code (`{ refusal }`), for the page to say in its
// user's words; any other error as no more than publicErrorMessage lets out.
// The check and the write it allows take one turn (changingAccounts).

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
    const result = await userService.createUser(payload, () => assertMayChangeUser(session.userId, null, payload));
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
    const user = await changingAccounts(async () =>
      userService.updateUser(userId, payload, await assertMayChangeUser(session.userId, userId, payload)),
    );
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
    try {
      await changingAccounts(async () =>
        userService.deleteUser(userId, session.userId, await assertMayManageUser(session.userId, userId, "delete")),
      );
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
    await changingAccounts(async () =>
      userService.setEnabled(userId, true, await assertMayManageUser(session.userId, userId, "toggle")),
    );
    revalidatePath("/admin/users");
  }, "Failed to enable user");
}

export async function disableUserAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  return refusing(async () => {
    await changingAccounts(async () =>
      userService.setEnabled(userId, false, await assertMayManageUser(session.userId, userId, "toggle")),
    );
    revalidatePath("/admin/users");
  }, "Failed to disable user");
}

export async function resetUserPasswordAction(userId: string) {
  const session = await requirePermission("admin.users");
  assertNotInMaintenance();
  return refusing(async () => {
    const { account, tempPassword, emailSent } = await userService.resetPassword(
      userId,
      () => assertMayManageUser(session.userId, userId, "reset"),
      session.userId,
    );
    // Their own: they go on, or the page with the new password would be gone before it was read.
    if (String(account._id) === session.userId) {
      const jar = await cookies();
      await goOnAfterNewPassword(account, jar, jar);
    }
    return { tempPassword, emailSent };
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
    const role = await changingAccounts(async () => {
      await assertMayChangeRole(session.userId, null, payload);
      return roleService.createRole(payload);
    });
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
    const role = await changingAccounts(async () =>
      roleService.updateRole(roleId, payload, await assertMayChangeRole(session.userId, roleId, payload)),
    );
    if (!role) throw notFound("Role not found");
    revalidatePath("/admin/roles");
    return JSON.parse(JSON.stringify(role));
  }, "Failed to update role");
}

export async function deleteRoleAction(roleId: string) {
  const session = await requirePermission("admin.roles");
  assertNotInMaintenance();
  return refusing(async () => {
    await changingAccounts(async () =>
      roleService.deleteRole(roleId, await assertMayChangeRole(session.userId, roleId, {}, true)),
    );
    revalidatePath("/admin/roles");
  }, "Failed to delete role");
}
