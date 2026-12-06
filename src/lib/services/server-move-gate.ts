import "server-only";

import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { HostEmptyRunModel } from "@/lib/db/models/host-empty-run";
import { ServerModel, type IServer } from "@/lib/db/models/server";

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
