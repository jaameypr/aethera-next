import "server-only";

import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { HostEmptyRunModel } from "@/lib/db/models/host-empty-run";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel } from "@/lib/db/models/server-move";

/**
 * While a server moves to another host (design 6.7 step 1), start, stop,
 * backup and file actions are refused: the move stopped the server, copies
 * its folder, and switches its record; anything written meanwhile would be
 * lost or land on the wrong host. See server-move.service.
 */

export const SERVER_MOVING = "SERVER_MOVING";
export const SERVER_MOVING_MESSAGE =
  "The server is being moved to another host; try again once the move has ended";

/** Refuses (409, SERVER_MOVING) a server that is being moved. */
export function assertNotMoving(server: Pick<IServer, "move"> | null | undefined): void {
  if (server?.move) throw new HttpError(409, SERVER_MOVING_MESSAGE, SERVER_MOVING);
}

/** The same for a server known by its id. A server that is not there is not refused here. */
export async function assertServerNotMoving(serverId: string): Promise<void> {
  await connectDB();
  assertNotMoving(await ServerModel.findById(serverId).select("move").lean());
}

/**
 * Refuses (409, SERVER_MOVING) deleting a backup that a move copies now:
 * one of a server that is being moved, or one of a deleted server that a run
 * of "empty this host" copies.
 */
export async function assertBackupNotMoving(backup: {
  _id: { toString(): string };
  serverId: { toString(): string };
}): Promise<void> {
  await connectDB();
  assertNotMoving(await ServerModel.findById(backup.serverId).select("move").lean());
  const copied = await HostEmptyRunModel.exists({
    items: { $elemMatch: { kind: "backup", refId: backup._id, state: "moving" } },
  });
  if (copied) throw new HttpError(409, "This backup is being moved to another host right now", SERVER_MOVING);
}

// ---------------------------------------------------------------------------
// Changes to a server's files that began before its mark
// ---------------------------------------------------------------------------

const writeState = globalThis as typeof globalThis & {
  __aetheraServerWrites?: Map<string, number>;
};
const writes = (writeState.__aetheraServerWrites ??= new Map());

/**
 * Runs a change to the server's files (a write, an upload, an add-on, a
 * delete): it counts as under way from before the mark is looked at until it
 * has ended, and `work` looks at the mark itself (assertNotMoving). A move
 * that marks the server meanwhile waits for it before it lists the folder
 * (writesSettled), so what was written is in the copy; one that starts after
 * the mark is refused. The panel is one process (on globalThis, so copies of
 * this module in several bundles share it).
 */
export async function whileWriting<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  const key = String(serverId);
  writes.set(key, (writes.get(key) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = (writes.get(key) ?? 1) - 1;
    if (left > 0) writes.set(key, left);
    else writes.delete(key);
  }
}

/** Waits until no change to the server's files is under way; false when that took longer than `ms`. */
export async function writesSettled(serverId: string, ms: number): Promise<boolean> {
  const key = String(serverId);
  const end = Date.now() + ms;
  while (writes.has(key)) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

// ---------------------------------------------------------------------------
// Deleting a server whose move is not over
// ---------------------------------------------------------------------------

export const MOVE_UNCONFIRMED = "MOVE_UNCONFIRMED";

/**
 * Refuses (409, MOVE_UNCONFIRMED) deleting a server whose last move is not
 * over: under way, its copy left behind waiting for a confirmation, or a
 * cleanup of it waiting for a host. Its move is confirmed (or gone back
 * from) first, so nothing it left on a host stays there unseen.
 */
export async function assertNoMoveLeft(serverId: string): Promise<void> {
  await connectDB();
  const open = await ServerMoveModel.exists({
    serverId,
    $or: [
      { state: { $in: ["moving", "moved", "reverting", "reverted", "confirming"] } },
      { state: "failed", asideOnTarget: true },
      // A cleanup that waits for a host: it may still set a folder aside there.
      { pending: { $ne: [] } },
    ],
  });
  if (open) {
    throw new HttpError(
      409,
      "The server's move is not over: confirm it (or go back) on the server's page before deleting the server",
      MOVE_UNCONFIRMED,
    );
  }
}
