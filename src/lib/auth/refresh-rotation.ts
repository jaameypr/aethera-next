import crypto from "crypto";
import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { RefreshTokenModel } from "@/lib/db/models/refresh-token";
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

/**
 * Exchanges a refresh token for a new access/refresh pair.
 *
 * The exchange retires the presented token atomically, so two requests can
 * never both believe they were first. A token retired by an exchange is
 * accepted again within REFRESH_REUSE_GRACE_MS; a token revoked by logout is
 * not.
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

  let tokenDoc = await RefreshTokenModel.findOneAndUpdate(
    { jti: payload.jti, revoked: false, expiresAt: { $gt: now } },
    { $set: { revoked: true, rotatedAt: now } },
    { returnDocument: "before" },
  );

  if (!tokenDoc) {
    const retired = await RefreshTokenModel.findOne({ jti: payload.jti });
    const reusable =
      !!retired?.rotatedAt &&
      retired.expiresAt > now &&
      now.getTime() - retired.rotatedAt.getTime() <= REFRESH_REUSE_GRACE_MS;
    if (!reusable) return { ok: false, reason: "expired_or_revoked" };
    tokenDoc = retired;
  }

  const user = await UserModel.findById(payload.sub);
  if (!user || !user.enabled) return { ok: false, reason: "user_disabled" };

  const persistent = tokenDoc.persistent ?? true;
  const userId = user._id.toString();
  const jti = crypto.randomUUID();
  const access = await signAccessToken(userId, user.roles);
  const refresh = await signRefreshToken(userId, jti);

  await RefreshTokenModel.create({
    userId: user._id,
    jti,
    expiresAt: refresh.expiresAt,
    revoked: false,
    persistent,
  });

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
 * Ends a session for good: the token can no longer be exchanged, not even
 * within the reuse window.
 */
export async function revokeRefreshToken(token: string): Promise<void> {
  let payload;
  try {
    payload = await verifyRefreshToken(token);
  } catch {
    return; // not one of ours, nothing to revoke
  }
  await connectDB();
  await RefreshTokenModel.updateOne(
    { jti: payload.jti },
    { $set: { revoked: true }, $unset: { rotatedAt: 1 } },
  );
}
