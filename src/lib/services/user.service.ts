import "server-only";

import { AccessRefusalError, badRequest } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { assertNotChanged, COUNTED, stillAs, type RecordVersion } from "@/lib/db/record-version";
import { UserModel, type IUser } from "@/lib/db/models/user";
import {
  hashPassword,
  comparePassword,
  generateTempPassword,
} from "@/lib/auth/password";
import { accountClosed } from "@/lib/auth/account";
import { revokeAccountSessions } from "@/lib/auth/refresh-rotation";
import type { SessionAccount } from "@/lib/auth/sessions";
import { changingAccounts } from "./access-turns";
import { assertOwnsNoNetwork, leaveAllNetworks } from "@/lib/networks/account-removal";
import { canonicalId } from "@/lib/networks/ids";
import { sendPasswordResetMail } from "./smtp-module.service";
import { mayAddPeople } from "./project-access";
import type { PermissionEntry } from "@/lib/api/types";

/**
 * A user as the service hands it out: to the users page, its actions and the
 * user API, and so to a browser. The password hash stays in the database;
 * only the login and the password changes read it. So does the number its
 * sessions go by.
 */
export type PublicUser = Omit<IUser, "passwordHash" | "sessionEpoch">;

const NO_HASH = "-passwordHash -sessionEpoch";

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

/**
 * Creates an account. `check` refuses who may not; it takes its turn together
 * with the write (see access-turns), while the hashing and the mail, which
 * take long, are outside it.
 */
export async function createUser(
  data: {
    username: string;
    email?: string;
    password?: string;
    enabled?: boolean;
    roles?: string[];
    permissions?: PermissionEntry[];
  },
  check?: () => Promise<unknown>,
): Promise<{ user: PublicUser; tempPassword?: string; emailSent?: boolean }> {
  await connectDB();

  // Given directly (no-mail flow), or a temporary one (invitation flow).
  const tempPassword = data.password ? undefined : generateTempPassword();
  const passwordHash = await hashPassword(data.password || tempPassword!);

  const user = await changingAccounts(async () => {
    await check?.();
    return UserModel.create({
      username: data.username.toLowerCase(),
      email: (data.email || `${data.username}@localhost`).toLowerCase(),
      passwordHash,
      enabled: data.enabled ?? true,
      roles: data.roles || [],
      permissions: data.permissions || [],
    });
  });

  // Once the account is there: no mail names one that was refused.
  let emailSent = false;
  if (tempPassword && data.email) {
    // Reuse password-reset endpoint — same data shape (to, username, tempPassword)
    const result = await sendPasswordResetMail({ to: data.email, username: data.username, tempPassword });
    emailSent = result.sent;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { passwordHash: _hash, ...userObj } = user.toObject() as IUser;
  return { user: userObj as PublicUser, tempPassword, emailSent };
}

/**
 * The account's next number, written with what ends its sessions: whatever
 * was opened with the one before is over, from that moment (see auth/account).
 */
const SESSIONS_OVER = { $inc: { ...COUNTED.$inc, sessionEpoch: 1 } };

/**
 * A disabled account's sessions end for good, not for as long as it is
 * disabled: who had taken one over is not back in when it is enabled again.
 */
async function endSessions(id: string): Promise<void> {
  accountClosed(id);
  await revokeAccountSessions(id);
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
    { $set: update, ...(update.enabled === false ? SESSIONS_OVER : COUNTED) },
    { returnDocument: "after" },
  )
    .select(NO_HASH)
    .lean<PublicUser>();
  if (!user) await assertNotChanged(expected, () => UserModel.exists({ _id: id }));
  if (user && update.enabled === false) await endSessions(id);
  return user;
}

export async function setEnabled(
  id: string,
  enabled: boolean,
  expected?: RecordVersion,
): Promise<void> {
  await connectDB();
  const result = await UserModel.updateOne(stillAs(id, expected), {
    $set: { enabled },
    ...(enabled ? COUNTED : SESSIONS_OVER),
  });
  if (result.matchedCount === 0) await assertNotChanged(expected, () => UserModel.exists({ _id: id }));
  else if (!enabled) await endSessions(id);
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
  else accountClosed(id);
  await leaveAllNetworks(id, user?.username ?? id, actorId);
}

/** A new password ends the sessions. In the same turn the refresh tokens are revoked. */
const newPassword = (passwordHash: string) => ({ $set: { passwordHash }, ...SESSIONS_OVER });

/**
 * Gives the account a new password, and mails it if it can. `check` refuses
 * who may not, and gives the version it read; it takes its turn together with
 * the write (see access-turns), while the hashing and the mail, which take
 * long, are outside it. Every session of the account ends; `account` is what
 * a new one is started from, for who reset their own: `byId` says who asks,
 * and nobody is mailed the password they are shown.
 */
export async function resetPassword(
  id: string,
  check?: () => Promise<RecordVersion | undefined>,
  byId?: string,
): Promise<{ tempPassword: string; emailSent: boolean; account: SessionAccount }> {
  await connectDB();
  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);

  const user = await changingAccounts(async () => {
    const expected = await check?.();
    const changed = await UserModel.findOneAndUpdate(stillAs(id, expected), newPassword(passwordHash), {
      returnDocument: "after",
    })
      .select("email username roles sessionEpoch")
      .lean<Pick<IUser, "email" | "username"> & SessionAccount>();
    if (!changed) {
      await assertNotChanged(expected, () => UserModel.exists({ _id: id }));
      throw new Error("User not found");
    }
    await revokeAccountSessions(changed._id);
    return changed;
  });

  let emailSent = false;
  // Their own: it is on the page they are looking at. Every session of theirs
  // is over until the caller has started the next, which no mail server holds up.
  const ownAccount = canonicalId(byId) === String(user._id);
  if (user.email && !ownAccount) {
    const result = await sendPasswordResetMail({
      to: user.email,
      username: user.username,
      tempPassword,
    });
    emailSent = result.sent;
  }

  const { _id, roles, sessionEpoch } = user;
  return { tempPassword, emailSent, account: { _id, roles, sessionEpoch } };
}

/**
 * Changes a password by who proves the one it has. Hashing the new one takes
 * a while: it is written only while the account still has the one that was
 * proven, and is not disabled. An admin who gave it another one meanwhile has
 * the last word. Every session of the account ends, the caller's too: it goes
 * on with a new one (see goOnAfterNewPassword), started from what this returns.
 */
export async function changePassword(
  userId: string,
  data: { currentPassword: string; newPassword: string },
): Promise<SessionAccount> {
  await connectDB();
  const user = await UserModel.findById(userId);
  if (!user) throw new Error("User not found");

  const valid = await comparePassword(data.currentPassword, user.passwordHash);
  if (!valid) throw new AccessRefusalError(400, "Current password is incorrect", "WRONG_PASSWORD");

  const passwordHash = await hashPassword(data.newPassword);
  // In turn: it changes the record an admin's change may just have checked.
  return changingAccounts(async () => {
    const changed = await UserModel.findOneAndUpdate(
      { _id: userId, passwordHash: user.passwordHash, enabled: { $ne: false } },
      newPassword(passwordHash),
      { returnDocument: "after" },
    )
      .select("roles sessionEpoch")
      .lean<SessionAccount>();
    if (!changed) {
      throw new AccessRefusalError(409, "This was changed in the meantime: reload and try again", "CHANGED_MEANWHILE");
    }
    await revokeAccountSessions(changed._id);
    return changed;
  });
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
