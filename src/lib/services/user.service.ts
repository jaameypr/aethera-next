import "server-only";

import { connectDB } from "@/lib/db/connection";
import { assertNotChanged, COUNTED, stillAs, type RecordVersion } from "@/lib/db/record-version";
import { UserModel, type IUser } from "@/lib/db/models/user";
import {
  hashPassword,
  comparePassword,
  generateTempPassword,
} from "@/lib/auth/password";
import { badRequest } from "@/lib/api/errors";
import { assertOwnsNoNetwork, leaveAllNetworks } from "@/lib/networks/account-removal";
import { canonicalId } from "@/lib/networks/ids";
import { sendPasswordResetMail } from "./smtp-module.service";
import { mayAddPeople } from "./project-access";
import type { PermissionEntry } from "@/lib/api/types";

/**
 * A user as the service hands it out: to the users page, its actions and the
 * user API, and so to a browser. The password hash stays in the database;
 * only the login and the password changes read it.
 */
export type PublicUser = Omit<IUser, "passwordHash">;

const NO_HASH = "-passwordHash";

// The writes to a user take `expected`, the version an access check read (see
// record-version): they go through only while the user is still that one.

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
  expected?: RecordVersion,
): Promise<PublicUser | null> {
  await connectDB();
  // A request's body has whatever it was sent.
  for (const field of ["username", "email"] as const) {
    if (patch[field] !== undefined && typeof patch[field] !== "string") throw badRequest(`Invalid ${field}`);
  }
  const update: Record<string, unknown> = {};
  if (patch.username !== undefined) update.username = patch.username.toLowerCase();
  if (patch.email !== undefined) update.email = patch.email.toLowerCase();
  if (patch.enabled !== undefined) update.enabled = patch.enabled;
  if (patch.roles !== undefined) update.roles = patch.roles;
  if (patch.permissions !== undefined) update.permissions = patch.permissions;

  const user = await UserModel.findOneAndUpdate(
    stillAs(id, expected),
    { $set: update, ...COUNTED },
    { returnDocument: "after" },
  )
    .select(NO_HASH)
    .lean<PublicUser>();
  if (!user) await assertNotChanged(expected, () => UserModel.exists({ _id: id }));
  return user;
}

export async function setEnabled(
  id: string,
  enabled: boolean,
  expected?: RecordVersion,
): Promise<void> {
  await connectDB();
  const result = await UserModel.updateOne(stillAs(id, expected), { $set: { enabled }, ...COUNTED });
  if (result.matchedCount === 0) await assertNotChanged(expected, () => UserModel.exists({ _id: id }));
}

/**
 * Deletes an account: 409 OWNS_NETWORKS for one that owns networks; a member
 * leaves its networks, and their logs name `actorId` for it. 400 for anything
 * that is no id: an object from a server action's caller would be a question
 * to the database, not an id. With `expected`, only while the record is still
 * that one (409 otherwise).
 */
export async function deleteUser(userId: string, actorId: string, expected?: RecordVersion): Promise<void> {
  const id = canonicalId(userId);
  if (!id) throw badRequest("Not a user id");
  await connectDB();
  await assertOwnsNoNetwork(id);
  const user = await UserModel.findById(id).select("username").lean();
  const result = await UserModel.deleteOne(stillAs(id, expected));
  if (result.deletedCount === 0) await assertNotChanged(expected, () => UserModel.exists({ _id: id }));
  await leaveAllNetworks(id, user?.username ?? id, actorId);
}

export async function resetPassword(
  id: string,
  expected?: RecordVersion,
): Promise<{ tempPassword: string; emailSent: boolean }> {
  await connectDB();
  const user = await UserModel.findById(id).select("email username").lean();
  if (!user) throw new Error("User not found");

  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);
  const result = await UserModel.updateOne(stillAs(id, expected), { $set: { passwordHash }, ...COUNTED });
  if (result.matchedCount === 0) {
    await assertNotChanged(expected, () => UserModel.exists({ _id: id }));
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

export async function getUserCount(): Promise<number> {
  await connectDB();
  return UserModel.countDocuments();
}
