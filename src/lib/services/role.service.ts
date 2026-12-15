import "server-only";

import { AccessRefusalError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { assertNotChanged, COUNTED, stillAs, type RecordVersion } from "@/lib/db/record-version";
import { RoleModel, type IRole } from "@/lib/db/models/role";
import { UserModel } from "@/lib/db/models/user";
import type { PermissionEntry } from "@/lib/api/types";

// The writes to a role take `expected`, the version an access check read (see
// record-version): they go through only while the role is still that one.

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
  expected?: RecordVersion,
): Promise<IRole | null> {
  await connectDB();
  const update: Record<string, unknown> = {};
  if (patch.name !== undefined) update.name = patch.name.toLowerCase();
  if (patch.description !== undefined) update.description = patch.description;
  if (patch.permissions !== undefined) update.permissions = patch.permissions;

  const role = await RoleModel.findOneAndUpdate(
    stillAs(id, expected),
    { $set: update, ...COUNTED },
    { returnDocument: "after" },
  ).lean<IRole>();
  if (!role) await assertNotChanged(expected, () => RoleModel.exists({ _id: id }));
  return role;
}

export async function deleteRole(id: string, expected?: RecordVersion): Promise<void> {
  await connectDB();
  const role = await RoleModel.findById(id);
  if (!role) throw new Error("Role not found");

  // Check if any users have this role assigned
  const usersWithRole = await UserModel.countDocuments({
    roles: role.name,
  });
  if (usersWithRole > 0) {
    throw new AccessRefusalError(
      409,
      `Cannot delete role "${role.name}" — it is assigned to ${usersWithRole} user(s)`,
      "ROLE_IN_USE",
    );
  }

  const result = await RoleModel.deleteOne(stillAs(id, expected));
  if (result.deletedCount === 0) await assertNotChanged(expected, () => RoleModel.exists({ _id: id }));
}
