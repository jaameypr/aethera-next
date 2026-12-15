import "server-only";

import { connectDB } from "@/lib/db/connection";
import { RoleModel, type IRole } from "@/lib/db/models/role";
import { UserModel } from "@/lib/db/models/user";
import type { PermissionEntry } from "@/lib/api/types";
import { AccessRefusalError } from "@/lib/api/errors";

/**
 * The version of a role an access check read (its `updatedAt`, null for a
 * record that has none): a write given it goes through only while the role is
 * still that one.
 */
export interface Expected {
  updatedAt: Date | null;
}

function asChecked(id: string, expected?: Expected): Record<string, unknown> {
  return expected ? { _id: id, updatedAt: expected.updatedAt } : { _id: id };
}

/** After a checked write that found nothing: 409 when the role is there, changed; else nothing (not found). */
async function assertNotChanged(id: string, expected?: Expected): Promise<void> {
  if (expected && (await RoleModel.exists({ _id: id }))) {
    throw new AccessRefusalError(409, "This was changed in the meantime: reload and try again", "CHANGED_MEANWHILE");
  }
}

export async function listAllRoles(): Promise<IRole[]> {
  await connectDB();
  return RoleModel.find().sort({ name: 1 }).lean<IRole[]>();
}

export async function getRoleById(id: string): Promise<IRole | null> {
  await connectDB();
  return RoleModel.findById(id).lean<IRole>();
}

export async function createRole(data: {
  name: string;
  description?: string;
  permissions: PermissionEntry[];
}): Promise<IRole> {
  await connectDB();
  const role = await RoleModel.create({
    name: data.name.toLowerCase(),
    description: data.description || "",
    permissions: data.permissions,
  });
  return role.toObject() as IRole;
}

export async function updateRole(
  id: string,
  patch: {
    name?: string;
    description?: string;
    permissions?: PermissionEntry[];
  },
  expected?: Expected,
): Promise<IRole | null> {
  await connectDB();
  const update: Record<string, unknown> = {};
  if (patch.name !== undefined) update.name = patch.name.toLowerCase();
  if (patch.description !== undefined) update.description = patch.description;
  if (patch.permissions !== undefined) update.permissions = patch.permissions;

  const role = await RoleModel.findOneAndUpdate(asChecked(id, expected), update, { returnDocument: "after" }).lean<IRole>();
  if (!role) await assertNotChanged(id, expected);
  return role;
}

export async function deleteRole(id: string, expected?: Expected): Promise<void> {
  await connectDB();
  const role = await RoleModel.findById(id);
  if (!role) throw new Error("Role not found");

  // Check if any users have this role assigned
  const usersWithRole = await UserModel.countDocuments({
    roles: role.name,
  });
  if (usersWithRole > 0) {
    throw new Error(
      `Cannot delete role "${role.name}" — it is assigned to ${usersWithRole} user(s)`,
    );
  }

  const result = await RoleModel.deleteOne(asChecked(id, expected));
  if (result.deletedCount === 0) await assertNotChanged(id, expected);
}
