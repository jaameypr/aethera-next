import "server-only";

import { randomUUID } from "node:crypto";
import os from "node:os";
import type { mongo } from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { PanelLeaseModel } from "@/lib/db/models/panel-lease";

/**
 * The one-process rule, enforced at the panel's start.
 *
 * The panel keeps its runner sessions, the order outbox, node presence and
 * its locks in memory, so it is ONE process per database. A process takes a
 * lease in the database before it starts anything (instrumentation.ts) and
 * renews it with a heartbeat. A second process finds the lease held and
 * does not start: it waits a while (the process before it may be going down
 * in a restart or a self-update, where the two overlap for a moment) and
 * then exits with a message that names the holder.
 *
 * The lease runs out `ttlMs` after its last renewal, by the database's own
 * clock, so a crashed panel's frees itself in that time, and a clean stop
 * gives it back at once. Only the panel server takes it: the backup worker
 * and the scripts are not a second panel and never ask for it.
 *
 * A database that does not answer says nothing of the lease. The start waits
 * for it as for a holder, and then goes on without the lease (after a reboot
 * the database may take longer than that): the heartbeat takes it once the
 * database is back, or ends the process if another one has it by then.
 */

export const LEASE_ID = "panel";
export const LEASE_TTL_MS = 30_000;
export const LEASE_HEARTBEAT_MS = 10_000;
/** A little longer than the lease: a crashed holder's has run out by then. */
export const LEASE_WAIT_MS = 45_000;
export const LEASE_POLL_MS = 2_000;

export interface LeaseTiming {
  ttlMs: number;
  heartbeatMs: number;
  waitMs: number;
  pollMs: number;
}

export const DEFAULT_TIMING: LeaseTiming = {
  ttlMs: LEASE_TTL_MS,
  heartbeatMs: LEASE_HEARTBEAT_MS,
  waitMs: LEASE_WAIT_MS,
  pollMs: LEASE_POLL_MS,
};

export interface LeaseHolder {
  host: string;
  pid: number;
  since: Date;
  expiresAt: Date;
}

export interface Lease {
  /** This process's id in the lease. */
  readonly id: string;
  stop(): Promise<void>;
  /** Stops renewing and gives nothing back, as a crash does (for tests). */
  abandon(): void;
}

/** The lease as the driver sees it. */
interface LeaseRow extends LeaseHolder {
  _id: string;
  holder: string;
}

export type Acquired = { ok: true; lease: Lease } | { ok: false; holder: LeaseHolder | null };

function isDuplicate(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: number }).code === 11000;
}

/**
 * Takes the lease if it is free, run out, or this process's. False when
 * another process holds it. Any other failure (the database does not answer)
 * is thrown.
 */
async function tryTake(id: string, ttlMs: number): Promise<boolean> {
  await connectDB();
  // By the driver: an update by a pipeline has the database's own time, which
  // two machines whose clocks differ agree on.
  const leases = PanelLeaseModel.collection as unknown as mongo.Collection<LeaseRow>;
  const mine = [
    {
      $set: {
        holder: id,
        host: { $literal: os.hostname() },
        pid: process.pid,
        since: { $cond: [{ $eq: ["$holder", id] }, { $ifNull: ["$since", "$$NOW"] }, "$$NOW"] },
        expiresAt: { $add: ["$$NOW", ttlMs] },
      },
    },
  ];
  const free = { $or: [{ holder: id }, { $expr: { $lte: ["$expiresAt", "$$NOW"] } }] };
  if ((await leases.updateOne({ _id: LEASE_ID, ...free }, mine)).matchedCount > 0) return true;
  try {
    await leases.updateOne({ _id: LEASE_ID, holder: id }, mine, { upsert: true });
    return true;
  } catch (err) {
    // The document exists, held by another process that did not run out: the upsert's insert is refused.
    if (isDuplicate(err)) return false;
    throw err;
  }
}

async function holderOf(): Promise<LeaseHolder | null> {
  const doc = await PanelLeaseModel.findById(LEASE_ID).lean();
  return doc ? { host: doc.host, pid: doc.pid, since: doc.since, expiresAt: doc.expiresAt } : null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Takes the lease, waiting up to `waitMs` for a holder that is going down, or
 * for a database that does not answer. Refused when another process was seen
 * to hold it. Where the database said nothing in all that time, the lease is
 * given all the same, not held yet: the heartbeat takes it.
 *
 * `onLost` is called when the process later finds another process holding it
 * (it could not renew for longer than the lease lasts, or never had it): it
 * must stop.
 */
export async function acquirePanelLease(
  onLost: (holder: LeaseHolder | null) => void,
  timing: Partial<LeaseTiming> = {},
): Promise<Acquired> {
  const t = { ...DEFAULT_TIMING, ...timing };
  const id = randomUUID();
  const until = performance.now() + t.waitMs;
  let others = false;
  for (;;) {
    try {
      if (await tryTake(id, t.ttlMs)) break;
      others = true;
    } catch (err) {
      if (performance.now() >= until && !others) {
        console.warn("[aethera] The one-process lease could not be taken yet, as the database does not answer:", err);
        break;
      }
    }
    if (performance.now() >= until) return { ok: false, holder: await holderOf().catch(() => null) };
    await sleep(t.pollMs);
  }

  let stopped = false;
  let renewing: Promise<void> | null = null;
  const renew = async () => {
    try {
      if (await tryTake(id, t.ttlMs)) return;
    } catch {
      // The database does not answer: the next beat tries again. A lease that
      // runs out meanwhile is taken back at the next beat if nobody took it.
      return;
    }
    if (stopped) return;
    stopped = true;
    clearInterval(beat);
    onLost(await holderOf().catch(() => null));
  };
  const beat = setInterval(() => {
    renewing ??= renew().finally(() => (renewing = null));
  }, t.heartbeatMs);
  beat.unref?.();

  const lease: Lease = {
    id,
    abandon() {
      clearInterval(beat);
      stopped = true;
    },
    async stop() {
      clearInterval(beat);
      if (stopped) return;
      stopped = true;
      // One under way would take it again after it was given back.
      await renewing;
      // Run out at once: the process after this one need not wait for the time.
      await PanelLeaseModel.updateOne({ _id: LEASE_ID, holder: id }, { $set: { expiresAt: new Date(0) } }).catch(() => {});
    },
  };
  return { ok: true, lease };
}

/** The message a refused process exits with. */
export function refusedMessage(holder: LeaseHolder | null): string {
  const who = holder
    ? `process ${holder.pid} on ${holder.host} (since ${holder.since.toISOString()}, renewed until ${holder.expiresAt.toISOString()})`
    : "another process";
  return (
    `Another Aethera panel process already runs on this database: ${who}. ` +
    "The panel is ONE process per database (runner sessions, orders, node presence and locks live in its memory), " +
    "so this one does not start. Stop the other one, or give this panel its own database."
  );
}

/**
 * Called first when the panel starts: takes the lease, and exits the process
 * with a clear message when another one holds it. Without a database
 * (nothing to share) it does nothing; one that does not answer does not stop
 * the start (the panel is of no use without it, and says so elsewhere).
 */
export async function enforceOneProcess(
  options: { exit?: (code: number) => void; timing?: Partial<LeaseTiming>; onStop?: (stop: () => Promise<void>) => void } = {},
): Promise<void> {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  if (!process.env.MONGODB_URI) return;
  const result = await acquirePanelLease((holder) => {
    console.error(`[aethera] This process does not have the panel's lease (any more). ${refusedMessage(holder)} This process exits.`);
    exit(1);
  }, options.timing);
  if (!result.ok) {
    console.error(`[aethera] ${refusedMessage(result.holder)}`);
    exit(1);
    return;
  }
  options.onStop?.(() => result.lease.stop());
}
