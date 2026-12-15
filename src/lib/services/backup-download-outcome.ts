import "server-only";

import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";

// ---------------------------------------------------------------------------
// How a download of a backup ended
//
// A download whose archive turns out not to be the one that was made ends
// with an error in place of its last piece (backup-copy, checkedArchive): the
// browser shows it as failed, the page nothing of it. So a page that starts a
// download names it with a ticket of its own, and asks afterwards how it
// ended. Kept in this process for a while, per user; never more than so many.
// ---------------------------------------------------------------------------

/** A ticket as a page makes one (crypto.randomUUID). */
const TICKET = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** How long the outcome of a download that ended is kept for its page. */
const KEPT_MS = 15 * 60_000;
const KEPT_MAX = 1000;

export type DownloadOutcome =
  | { state: "running" }
  | { state: "done" }
  /** `error`: ARCHIVE_CHANGED, or null when it broke off for another reason. */
  | { state: "failed"; error: string | null }
  /** Not known here: never started, cancelled by the user, or long ago. */
  | { state: "unknown" };

interface Kept {
  outcome: DownloadOutcome;
  until: number;
}

declare global {
  var aetheraDownloadOutcomes: Map<string, Kept> | undefined;
}

const kept = () => (globalThis.aetheraDownloadOutcomes ??= new Map());
const keyOf = (userId: string, ticket: string) => `${userId}:${ticket}`;

export function isDownloadTicket(value: unknown): value is string {
  return typeof value === "string" && TICKET.test(value);
}

function note(userId: string, ticket: string, outcome: DownloadOutcome): void {
  const all = kept();
  const key = keyOf(userId, ticket);
  all.delete(key);
  all.set(key, { outcome, until: outcome.state === "running" ? Infinity : Date.now() + KEPT_MS });
  // The oldest go first, those that ended long ago in any case.
  const now = Date.now();
  for (const [k, v] of all) if (all.size > KEPT_MAX || v.until < now) all.delete(k);
}

/** How the download `userId` started under `ticket` ended, as far as this process knows. */
export function downloadOutcome(userId: string, ticket: string): DownloadOutcome {
  const entry = kept().get(keyOf(userId, ticket));
  return entry && entry.until >= Date.now() ? entry.outcome : { state: "unknown" };
}

/** `stream` as it is, with how it ends noted under the ticket. */
export function followedDownload(
  stream: ReadableStream<Uint8Array>,
  userId: string,
  ticket: string,
): ReadableStream<Uint8Array> {
  note(userId, ticket, { state: "running" });
  const reader = stream.getReader();
  // A read still open when the browser lets go ends as if done: not noted.
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch (err) {
        if (cancelled) return;
        // Only what the page can say in its user's words; anything else is "it broke off".
        const error = err instanceof Error && err.message === ARCHIVE_CHANGED ? ARCHIVE_CHANGED : null;
        note(userId, ticket, { state: "failed", error });
        controller.error(err);
        return;
      }
      if (cancelled) return;
      if (read.done) {
        note(userId, ticket, { state: "done" });
        controller.close();
      } else {
        controller.enqueue(read.value);
      }
    },
    async cancel(reason) {
      // The browser let go of it (the user cancelled it): nothing to say.
      cancelled = true;
      kept().delete(keyOf(userId, ticket));
      await reader.cancel(reason).catch(() => {});
    },
  });
}
