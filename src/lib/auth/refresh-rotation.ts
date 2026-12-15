import crypto from "crypto";
import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { RefreshTokenModel, type IRefreshToken } from "@/lib/db/models/refresh-token";
import {
  verifyRefreshToken,
  signAccessToken,
  signRefreshToken,
} from "@/lib/auth/jwt";

/**
 * How long a refresh token stays usable after it has been exchanged.
 *
 * A browser sends the same refresh cookie on every request until the response
 * carrying its successor arrives. When the access token runs out, several
 * requests (page, data fetches, event streams, a second tab) therefore present
 * the same token at once. Without this window only the first one is served and
 * the rest are told the session is gone.
 */
export const REFRESH_REUSE_GRACE_MS = 60_000;

export type RefreshRejection = "invalid" | "expired_or_revoked" | "user_disabled";

export type RefreshResult =
  | {
      ok: true;
      accessToken: string;
      accessExpiresAt: Date;
      refreshToken: string;
      refreshExpiresAt: Date;
      persistent: boolean;
      user: { id: string; username: string; email: string; roles: string[] };
    }
  | { ok: false; reason: RefreshRejection };

const REJECTED = { ok: false, reason: "expired_or_revoked" } as const;

/**
 * The session a token belongs to: a login's refresh token and every token it
 * was exchanged for since. Tokens from before sessions were tracked carry no
 * id; such a token is the first of its session.
 */
function sessionOf(token: Pick<IRefreshToken, "jti" | "familyId">): string {
  return token.familyId ?? token.jti;
}

/**
 * Ends a session: none of its tokens can be exchanged any more, not even
 * within the reuse window.
 *
 * An exchange may be storing the session's next token at this very moment.
 * Two things together make sure that token does not outlive the session:
 * this function writes until it finds no usable token left, and the exchange
 * looks once more at the token it took after it has stored the successor
 * (see rotateRefreshToken). A successor stored before the last look here is
 * revoked here; one stored after it is revoked by the exchange, which by then
 * sees that its token was revoked.
 */
async function revokeSession(sessionId: string): Promise<void> {
  await revokeTokens({ $or: [{ familyId: sessionId }, { jti: sessionId }] });
}

async function revokeTokens(which: Record<string, unknown>): Promise<void> {
  for (let pass = 0; pass < 5; pass++) {
    await RefreshTokenModel.updateMany(which, {
      $set: { revoked: true },
      $unset: { rotatedAt: 1 },
    });
    if (!(await RefreshTokenModel.exists({ ...which, revoked: false }))) return;
  }
}

/**
 * Ends every session of an account, as a new password and its disabling do.
 * What this does not see (a login or an exchange under way) stores a token of
 * the number the account had before, which is not exchanged any more either.
 */
export async function revokeAccountSessions(userId: unknown): Promise<void> {
  await connectDB();
  await revokeTokens({ userId });
}

function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000;
}

/**
 * Exchanges a refresh token for a new access/refresh pair.
 *
 * A session has one usable refresh token at a time. The exchange retires the
 * presented token atomically, so two requests can never both believe they
 * were first. What happens to a token that is presented again:
 *
 *   - within REFRESH_REUSE_GRACE_MS of its exchange: a request that was
 *     already on its way. It is given the session's current token, the same
 *     one the first request got, not a second one of its own.
 *   - later than that: the browser the session lives in has long had the
 *     successor, so someone else holds a copy. Which holder is the user
 *     cannot be told: the whole session is ended and both log in again.
 *   - after a logout: refused. A logout ends the whole session.
 *   - after a new password of the account: refused, like every other token
 *     from before it.
 */
export async function rotateRefreshToken(token: string): Promise<RefreshResult> {
  let payload;
  try {
    payload = await verifyRefreshToken(token);
  } catch {
    return { ok: false, reason: "invalid" };
  }

  await connectDB();
  const now = new Date();

  // The successor is named in the same write that retires the token, so the
  // requests arriving in its wake know which token the session continues with.
  let nextJti: string = crypto.randomUUID();

  let presented = await RefreshTokenModel.findOneAndUpdate(
    { jti: payload.jti, revoked: false, expiresAt: { $gt: now } },
    { $set: { revoked: true, rotatedAt: now, successorJti: nextJti } },
    { returnDocument: "before" },
  );

  if (!presented) {
    const retired = await RefreshTokenModel.findOne({ jti: payload.jti });
    // Unknown, expired, or revoked by a logout (which clears rotatedAt).
    if (!retired?.rotatedAt || retired.expiresAt <= now) return REJECTED;

    if (now.getTime() - retired.rotatedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
      console.warn(
        `[auth] A refresh token of user ${retired.userId} was presented long after it was exchanged: ` +
          "its session has been ended",
      );
      await revokeSession(sessionOf(retired));
      return REJECTED;
    }

    const current = await RefreshTokenModel.findOne({
      familyId: sessionOf(retired),
      revoked: false,
      expiresAt: { $gt: now },
    });
    const currentJti = current?.jti ?? retired.successorJti;
    if (!currentJti) return REJECTED;

    nextJti = currentJti;
    presented = retired;
  }

  const user = await UserModel.findById(payload.sub);
  if (!user || !user.enabled) return { ok: false, reason: "user_disabled" };
  const sessionEpoch = presented.sessionEpoch ?? 0;
  if (sessionEpoch !== (user.sessionEpoch ?? 0)) return REJECTED;

  const persistent = presented.persistent ?? true;
  const userId = user._id.toString();
  const access = await signAccessToken(userId, user.roles, sessionEpoch);
  const refresh = await signRefreshToken(userId, nextJti);

  // Stored once, whichever request gets here first: the one that exchanged
  // the token or one that arrived in its wake.
  try {
    await RefreshTokenModel.updateOne(
      { jti: nextJti },
      {
        $setOnInsert: {
          userId: user._id,
          familyId: sessionOf(presented),
          expiresAt: refresh.expiresAt,
          revoked: false,
          persistent,
          sessionEpoch,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    // Two requests stored it at the same moment: one of them did.
    if (!isDuplicateKey(err)) throw err;
  }

  // The session may have been ended (a logout) between taking the token and
  // storing its successor: then that successor was not there to be revoked.
  // A session that was ended has no exchanged token left (see revokeSession).
  const stillExchanged = await RefreshTokenModel.exists({
    jti: presented.jti,
    rotatedAt: { $exists: true },
  });
  if (!stillExchanged) {
    await RefreshTokenModel.updateOne({ jti: nextJti }, { $set: { revoked: true } });
    return REJECTED;
  }

  return {
    ok: true,
    accessToken: access.token,
    accessExpiresAt: access.expiresAt,
    refreshToken: refresh.token,
    refreshExpiresAt: refresh.expiresAt,
    persistent,
    user: {
      id: userId,
      username: user.username,
      email: user.email,
      roles: user.roles,
    },
  };
}

/**
 * Logs out: ends the session the token belongs to. Neither this token nor
 * any other token of the session can be exchanged afterwards.
 */
export async function revokeRefreshToken(token: string): Promise<void> {
  let payload;
  try {
    payload = await verifyRefreshToken(token);
  } catch {
    return; // not one of ours, nothing to revoke
  }
  await connectDB();

  const presented = await RefreshTokenModel.findOne({ jti: payload.jti });
  if (!presented) return; // expired and gone
  await revokeSession(sessionOf(presented));
}
