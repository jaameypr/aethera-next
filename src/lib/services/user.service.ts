import "server-only";

import { connectDB } from "@/lib/db/connection";
import { UserModel, type IUser } from "@/lib/db/models/user";
import {
  hashPassword,
  comparePassword,
  generateTempPassword,
} from "@/lib/auth/password";
import { sendPasswordResetMail } from "./smtp-module.service";
import type { PermissionEntry } from "@/lib/api/types";

/**
 * A user as the service hands it out: to the users page, its actions and the
 * user API, and so to a browser. The password hash stays in the database;
 * only the login and the password changes read it.
 */
export type PublicUser = Omit<IUser, "passwordHash">;

const NO_HASH = "-passwordHash";

export async function listAllUsers(): Promise<PublicUser[]> {
  await connectDB();
  return UserModel.find().select(NO_HASH).sort({ createdAt: -1 }).lean<PublicUser[]>();
}

export async function getUserById(id: string): Promise<PublicUser | null> {
  await connectDB();
  return UserModel.findById(id).select(NO_HASH).lean<PublicUser>();
}

export async function getByUsernameOrEmail(
  identifier: string,
): Promise<PublicUser | null> {
  await connectDB();
  const lower = identifier.toLowerCase();
  return UserModel.findOne({
    $or: [{ username: lower }, { email: lower }],
  })
    .select(NO_HASH)
    .lean<PublicUser>();
}

export async function createUser(data: {
  username: string;
  email?: string;
  password?: string;
  enabled?: boolean;
  roles?: string[];
  permissions?: PermissionEntry[];
}): Promise<{ user: PublicUser; tempPassword?: string; emailSent?: boolean }> {
  await connectDB();

  let passwordHash: string;
  let tempPassword: string | undefined;
  let emailSent = false;

  if (data.password) {
    // Direct password provided (setup wizard / no-mail flow)
    passwordHash = await hashPassword(data.password);
  } else {
    // Generate temp password (invitation flow)
    tempPassword = generateTempPassword();
    passwordHash = await hashPassword(tempPassword);

    // Try to send invitation email via SMTP module
    if (data.email) {
      const { sendPasswordResetMail: sendWelcome } = await import("./smtp-module.service");
      // Reuse password-reset endpoint — same data shape (to, username, tempPassword)
      const result = await sendWelcome({
        to: data.email,
        username: data.username,
        tempPassword,
      });
      emailSent = result.sent;
    }
  }

  const user = await UserModel.create({
    username: data.username.toLowerCase(),
    email: (data.email || `${data.username}@localhost`).toLowerCase(),
    passwordHash,
    enabled: data.enabled ?? true,
    roles: data.roles || [],
    permissions: data.permissions || [],
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { passwordHash: _hash, ...userObj } = user.toObject() as IUser;
  return { user: userObj as PublicUser, tempPassword, emailSent };
}

export async function updateUser(
  id: string,
  patch: {
    username?: string;
    email?: string;
    enabled?: boolean;
    roles?: string[];
    permissions?: PermissionEntry[];
  },
): Promise<PublicUser | null> {
  await connectDB();
  const update: Record<string, unknown> = {};
  if (patch.username !== undefined) update.username = patch.username.toLowerCase();
  if (patch.email !== undefined) update.email = patch.email.toLowerCase();
  if (patch.enabled !== undefined) update.enabled = patch.enabled;
  if (patch.roles !== undefined) update.roles = patch.roles;
  if (patch.permissions !== undefined) update.permissions = patch.permissions;

  return UserModel.findByIdAndUpdate(id, update, { returnDocument: "after" }).select(NO_HASH).lean<PublicUser>();
}

export async function setEnabled(
  id: string,
  enabled: boolean,
): Promise<void> {
  await connectDB();
  await UserModel.findByIdAndUpdate(id, { enabled });
}

export async function deleteUser(id: string): Promise<void> {
  await connectDB();
  await UserModel.findByIdAndDelete(id);
}

export async function resetPassword(
  id: string,
): Promise<{ tempPassword: string; emailSent: boolean }> {
  await connectDB();
  const user = await UserModel.findById(id);
  if (!user) throw new Error("User not found");

  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);
  user.passwordHash = passwordHash;
  await user.save();

  let emailSent = false;
  if (user.email) {
    const result = await sendPasswordResetMail({
      to: user.email,
      username: user.username,
      tempPassword,
    });
    emailSent = result.sent;
  }

  return { tempPassword, emailSent };
}

export async function changePassword(
  userId: string,
  data: { currentPassword: string; newPassword: string },
): Promise<void> {
  await connectDB();
  const user = await UserModel.findById(userId);
  if (!user) throw new Error("User not found");

  const valid = await comparePassword(data.currentPassword, user.passwordHash);
  if (!valid) throw new Error("Current password is incorrect");

  user.passwordHash = await hashPassword(data.newPassword);
  await user.save();
}

export async function getUserCount(): Promise<number> {
  await connectDB();
  return UserModel.countDocuments();
}
