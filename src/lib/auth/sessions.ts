import "server-only";

import crypto from "crypto";
import { connectDB } from "@/lib/db/connection";
import { RefreshTokenModel } from "@/lib/db/models/refresh-token";
import type { IUser } from "@/lib/db/models/user";
import { signAccessToken, signRefreshToken, verifyRefreshToken } from "./jwt";
import {
  buildAccessCookieOptions,
  buildAccessExpCookieOptions,
  buildRefreshCookieOptions,
} from "./cookie-options";

/** What a session is made of: the account as it was read (or written) when its password was proven. */
export type SessionAccount = Pick<IUser, "_id" | "roles" | "sessionEpoch">;

export interface SessionTokens {
  accessToken: string;
  accessExpiresAt: Date;
  refreshToken: string;
  refreshExpiresAt: Date;
  /** Whether the login is remembered: its cookie outlives the browser's session. */
  persistent: boolean;
}

/**
 * Starts a session, at the account's number as `account` has it, not as it
 * is by now: a new password that came in between ends this session with the
 * others.
 */
export async function startSession(account: SessionAccount, persistent: boolean): Promise<SessionTokens> {
  await connectDB();
  const userId = account._id.toString();
  const epoch = account.sessionEpoch ?? 0;
  const jti = crypto.randomUUID();
  const access = await signAccessToken(userId, account.roles, epoch);
  const refresh = await signRefreshToken(userId, jti);

  await RefreshTokenModel.create({
    userId: account._id,
    jti,
    familyId: jti, // the first token of a new session
    sessionEpoch: epoch,
    expiresAt: refresh.expiresAt,
    revoked: false,
    persistent,
  });
  return {
    accessToken: access.token,
    accessExpiresAt: access.expiresAt,
    refreshToken: refresh.token,
    refreshExpiresAt: refresh.expiresAt,
    persistent,
  };
}

/** Where cookies are read from and set: a request's and an answer's, or, in a server action, the one store. */
interface CookieSource {
  get(name: string): { value: string } | undefined;
}
interface CookieTarget {
  set(name: string, value: string, options: ReturnType<typeof buildAccessCookieOptions>): unknown;
}

export function setSessionCookies(target: CookieTarget, tokens: SessionTokens): void {
  target.set("access_token", tokens.accessToken, buildAccessCookieOptions());
  target.set(
    "access_token_exp",
    tokens.accessExpiresAt.toISOString(),
    buildAccessExpCookieOptions(tokens.accessExpiresAt),
  );
  target.set(
    "refresh_token",
    tokens.refreshToken,
    buildRefreshCookieOptions({ persist: tokens.persistent, refreshExpiresAt: tokens.refreshExpiresAt }),
  );
}

/**
 * Lets the browser that set its account's new password go on without a login:
 * it gets a new session, remembered as the old one was. A new one, not the
 * old one spared: whoever holds a copy of this browser's cookies is out too.
 */
export async function goOnAfterNewPassword(
  account: SessionAccount,
  from: CookieSource,
  to: CookieTarget,
): Promise<void> {
  const remembered = await wasRemembered(account, from.get("refresh_token")?.value);
  setSessionCookies(to, await startSession(account, remembered));
}

async function wasRemembered(account: SessionAccount, refreshToken: string | undefined): Promise<boolean> {
  if (!refreshToken) return false;
  let jti: string;
  try {
    jti = (await verifyRefreshToken(refreshToken)).jti;
  } catch {
    return false;
  }
  await connectDB();
  const token = await RefreshTokenModel.findOne({ jti, userId: account._id }).select("persistent").lean();
  // Without a word on it: from before it was stored, when every login was.
  return token ? (token.persistent ?? true) : false;
}
