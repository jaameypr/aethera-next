import "server-only";

import { connectDB } from "@/lib/db/connection";
import { UserModel, type IUser } from "@/lib/db/models/user";
import {
  hashPassword,
  comparePassword,
  generateTempPassword,
} from "@/lib/auth/password";
import { sendPasswordResetMail } from "./smtp-module.service";
import { mayAddPeople } from "./project-access";
import { AccessRefusalError } from "@/lib/api/errors";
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
  expected?: Expected,
): Promise<PublicUser | null> {
  await connectDB();
  const update: Record<string, unknown> = {};
  if (patch.username !== undefined) update.username = patch.username.toLowerCase();
  if (patch.email !== undefined) update.email = patch.email.toLowerCase();
  if (patch.enabled !== undefined) update.enabled = patch.enabled;
  if (patch.roles !== undefined) update.roles = patch.roles;
  if (patch.permissions !== undefined) update.permissions = patch.permissions;

  const user = await UserModel.findOneAndUpdate(asChecked(id, expected), update, { returnDocument: "after" })
    .select(NO_HASH)
    .lean<PublicUser>();
  if (!user) await assertNotChanged(id, expected);
  return user;
}

export async function setEnabled(
  id: string,
  enabled: boolean,
  expected?: Expected,
): Promise<void> {
  await connectDB();
  const result = await UserModel.updateOne(asChecked(id, expected), { $set: { enabled } });
  if (result.matchedCount === 0) await assertNotChanged(id, expected);
}

export async function deleteUser(id: string, expected?: Expected): Promise<void> {
  await connectDB();
  const result = await UserModel.deleteOne(asChecked(id, expected));
  if (result.deletedCount === 0) await assertNotChanged(id, expected);
}

export async function resetPassword(
  id: string,
  expected?: Expected,
): Promise<{ tempPassword: string; emailSent: boolean }> {
  await connectDB();
  const user = await UserModel.findById(id).select("email username").lean();
  if (!user) throw new Error("User not found");

  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);
  const result = await UserModel.updateOne(asChecked(id, expected), { $set: { passwordHash } });
  if (result.matchedCount === 0) {
    await assertNotChanged(id, expected);
    throw new Error("User not found");
  }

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

/** The longest text the user search looks for (no username is longer). */
const SEARCH_MAX = 64;
/** The most accounts the user search names. */
const SEARCH_LIMIT = 10;

/**
 * Enabled accounts other than `actorId` whose name holds `q` (as text, any
 * case), at most SEARCH_LIMIT: for adding someone to a project or a server.
 * Only who may add someone (see mayAddPeople) finds anyone; for everyone else,
 * and for a query that is no text, the answer is empty.
 */
export async function searchUsersToAdd(
  actorId: string,
  q: unknown,
): Promise<{ _id: string; username: string }[]> {
  if (typeof q !== "string") return [];
  const text = q.trim().slice(0, SEARCH_MAX);
  if (!text) return [];

  if (!(await mayAddPeople(actorId))) return [];

  await connectDB();
  const users = await UserModel.find({
    username: { $regex: escapeRegex(text), $options: "i" },
    _id: { $ne: actorId },
    enabled: true,
  })
    .select("_id username")
    .sort({ username: 1 })
    .limit(SEARCH_LIMIT)
    .lean();

  return users.map((u) => ({ _id: u._id.toString(), username: u.username as string }));
}

/** `text` as a pattern that matches it literally. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The version of a user an access check read (its `updatedAt`, null for a
 * record that has none): a write given it goes through only while the user is
 * still that one, so what was checked is what is changed.
 */
export interface Expected {
  updatedAt: Date | null;
}

function asChecked(id: string, expected?: Expected): Record<string, unknown> {
  return expected ? { _id: id, updatedAt: expected.updatedAt } : { _id: id };
}

/** After a checked write that found nothing: 409 when the user is there, changed; else nothing (not found). */
async function assertNotChanged(id: string, expected?: Expected): Promise<void> {
  if (expected && (await UserModel.exists({ _id: id }))) {
    throw new AccessRefusalError(409, "This was changed in the meantime: reload and try again", "CHANGED_MEANWHILE");
  }
}

export async function getUserCount(): Promise<number> {
  await connectDB();
  return UserModel.countDocuments();
}
