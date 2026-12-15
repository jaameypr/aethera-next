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
// from before the account's password was changed: its token carries the number
// the account had then (sessionEpoch), and a new password gives it the next.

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

/** How often an open stream asks for its account itself: for a change the panel did not make. */
const ASK_AGAIN_MS = 30_000;

/** The account was disabled or deleted: ends its open streams. The user service says so after such a write. */
export function accountClosed(userId: unknown): void {
  const id = canonicalObjectId(userId);
  for (const end of [...((id && streams().get(id)) || [])]) end();
}

/** Ends `channel`, opened by a session of this number, once the account is closed or has another. */
export function endWithAccount(
  userId: string,
  epoch: number,
  channel: Pick<SseChannel, "close" | "onClose">,
): void {
  const end = () => channel.close();
  const ask = () =>
    accountIsOpen(userId, epoch).then(
      (open) => {
        if (!open) end();
      },
      // The database is away: that says nothing of the account.
      () => {},
    );

  const ofAccount = streams().get(userId) ?? new Set<() => void>();
  ofAccount.add(end);
  streams().set(userId, ofAccount);
  const timer = setInterval(ask, ASK_AGAIN_MS);
  channel.onClose(() => {
    clearInterval(timer);
    ofAccount.delete(end);
    if (ofAccount.size === 0 && streams().get(userId) === ofAccount) streams().delete(userId);
  });

  // It may have been closed since the request was let in, before anyone here listened.
  void ask();
}
