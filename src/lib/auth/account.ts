import "server-only";

import { connectDB } from "@/lib/db/connection";
import { canonicalObjectId } from "@/lib/db/object-id";
import { UserModel } from "@/lib/db/models/user";
import type { SseChannel } from "@/lib/api/sse";

// An access token says who someone was when it was made, for as long as it
// runs (JWT_ACCESS_TTL). Whether the account is still there and enabled is
// asked of the database, so an account that is disabled or deleted is out at
// once: each request asks (see guards), and a stream, which is one request
// for as long as the page is open, ends with its account. So does a session
// from before the account got a new password or was disabled: its token
// carries the number the account had then (sessionEpoch), and both give it the
// next. And a stream ends with the login it was opened with: the page opens
// the next one by itself, which renews the login, if there still is one.

/**
 * Whether the account is there, not disabled, and still of the number a
 * session of it was started at: one read by _id, asked anew each time.
 * Nothing is kept, so nothing is out of date, whoever wrote it.
 */
export async function accountIsOpen(userId: unknown, epoch: number): Promise<boolean> {
  const id = canonicalObjectId(userId);
  if (!id) return false;
  await connectDB();
  // An account has no number until its first new password.
  const sessionEpoch = epoch === 0 ? { $in: [0, null] } : epoch;
  return !!(await UserModel.exists({ _id: id, enabled: { $ne: false }, sessionEpoch }));
}

declare global {
  /** What ends each open stream, by its account. On globalThis: actions and routes may each have a copy of this module. */
  var aetheraAccountStreams: Map<string, Set<() => void>> | undefined;
}

const streams = () => (globalThis.aetheraAccountStreams ??= new Map());

/** How often an open stream asks itself whether it may stay open: for what does not end it at once. */
const ASK_AGAIN_MS = 30_000;

/** How long after its login a stream is ended: one that ends with it itself, and tells its page why, comes first. */
const AFTER_LOGIN_MS = 1000;
/** The longest a timer can be. A login may be longer (JWT_ACCESS_TTL): its stream is opened anew meanwhile. */
const TIMER_MAX_MS = 2 ** 31 - 1;

/** The account was disabled or deleted: ends its open streams. The user service says so after such a write. */
export function accountClosed(userId: unknown): void {
  const id = canonicalObjectId(userId);
  for (const end of [...((id && streams().get(id)) || [])]) end();
}

/**
 * Ends `channel` once the account is closed, or once `allowed` says no: what
 * let the stream's request in, asked again for as long as it is open; and
 * soon after `loginUntil` (ms since 1970), when the login it came with ends.
 */
export function endWithAccount(
  userId: string,
  channel: Pick<SseChannel, "close" | "onClose">,
  allowed: () => Promise<boolean>,
  loginUntil?: number,
): void {
  const end = () => channel.close();
  const ask = () =>
    allowed().then(
      (still) => {
        if (!still) end();
      },
      // The database is away: that says nothing of the right.
      () => {},
    );

  const ofAccount = streams().get(userId) ?? new Set<() => void>();
  ofAccount.add(end);
  streams().set(userId, ofAccount);
  const timer = setInterval(ask, ASK_AGAIN_MS);
  const over =
    loginUntil === undefined
      ? undefined
      : setTimeout(end, Math.min(Math.max(loginUntil - Date.now(), 0) + AFTER_LOGIN_MS, TIMER_MAX_MS));
  channel.onClose(() => {
    clearInterval(timer);
    clearTimeout(over);
    ofAccount.delete(end);
    if (ofAccount.size === 0 && streams().get(userId) === ofAccount) streams().delete(userId);
  });

  // It may have been taken away since the request was let in, before anyone here listened.
  void ask();
}
