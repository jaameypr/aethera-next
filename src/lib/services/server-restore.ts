import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { badRequest, HttpError } from "@/lib/api/errors";
import { hostFor } from "@/lib/hosts";
import { assertBackupsHere } from "@/lib/nodes/server-guards";

/**
 * A backup is restored only into a server that is stopped and stays stopped.
 *
 * The restore claims the server on its record (`restoringSince`), in the same
 * step as it checks that the server is stopped; a start claims the server in
 * the same way only when no restore has (see claimStart). So whichever comes
 * second is refused. A container can also be started from outside the panel:
 * the restore looks at the container before it writes anything.
 */

export const RESTORE_IN_PROGRESS = "A backup is being restored into this server";

/** Refuses a start of a server that a backup is being restored into. */
export function assertNotRestoring(server: Pick<IServer, "restoringSince"> | null): void {
  if (server?.restoringSince) {
    throw new Error(`${RESTORE_IN_PROGRESS}. Wait for the restore to finish before starting it.`);
  }
}

/**
 * Refuses (400) when the server's container runs: a restore writes into the
 * folder the game uses.
 */
export async function assertContainerStopped(
  server: Pick<IServer, "host" | "containerId">,
): Promise<void> {
  if (!server.containerId) return;
  const seen = await hostFor(server).containers.inspect(server.containerId);
  if (seen?.state?.running) {
    throw badRequest(
      "The server's container is running: a backup is restored only into a stopped server",
    );
  }
}

/**
 * Claims a stopped server for a restore. Refused with 400 when the server is
 * not stopped or its container runs, with 409 when a restore into it is under
 * way already. Every claim is given back with releaseRestore.
 */
export async function claimRestore(serverId: string): Promise<IServer> {
  await connectDB();

  const where = await ServerModel.findById(serverId).select("host").lean();
  if (where) assertBackupsHere(where, "Restores");

  const server = await ServerModel.findOneAndUpdate(
    { _id: serverId, status: "stopped", restoringSince: null },
    { $set: { restoringSince: new Date() } },
    { returnDocument: "after" },
  ).lean<IServer>();
  if (!server) {
    const current = await ServerModel.findById(serverId).select("status restoringSince").lean();
    if (!current) throw new Error("Server not found");
    if (current.restoringSince) throw new HttpError(409, `${RESTORE_IN_PROGRESS} already`);
    throw badRequest("Server must be stopped to restore a backup");
  }

  try {
    await assertContainerStopped(server);
  } catch (err) {
    await releaseRestore(serverId);
    throw err;
  }
  return server;
}

/** Gives back the claim of claimRestore. */
export async function releaseRestore(serverId: string): Promise<void> {
  await connectDB();
  await ServerModel.updateOne({ _id: serverId }, { $unset: { restoringSince: 1 } });
}

/** After the panel's start: no restore of the process before is under way any more. */
export async function releaseAllRestores(): Promise<void> {
  await connectDB();
  const result = await ServerModel.updateMany(
    { restoringSince: { $ne: null } },
    { $unset: { restoringSince: 1 } },
  );
  if (result.modifiedCount > 0) {
    console.warn(
      `[server-restore] ${result.modifiedCount} server(s) were marked as being restored into when the panel stopped; the mark is cleared`,
    );
  }
}
