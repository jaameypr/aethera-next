import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { badRequest, HttpError } from "@/lib/api/errors";
import { assertNotMoving } from "@/lib/services/server-move-gate";
import { hostFor, LOCAL_HOST_ID } from "@/lib/hosts";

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

/** What a restore into a server on a node that could not be reached any more came to. */
export const NODE_AWAY_RESTORING =
  "The node could not be reached during the restore. The world may be partly restored: the restore may go on there. " +
  "The server cannot be started until the node says the restore has ended.";

declare global {
  var aetheraRestoresDriven: Set<string> | undefined;
}

/**
 * The claims this process took and gives back itself when its restore ends.
 * A claim on record that is not among them was left to a node: the node's
 * restore may still run there, and the claim is given back when the node
 * says it has ended (see backup-settle).
 */
function driven(): Set<string> {
  return (globalThis.aetheraRestoresDriven ??= new Set());
}

/** Whether this process drives the restore into this server (its claim is given back here). */
export function drivenHere(serverId: string): boolean {
  return driven().has(serverId);
}

/**
 * The node could not be reached during a restore into a server on it: the
 * restore may go on there. The claim stays on record until the node says it
 * has ended.
 */
export function leaveRestoreToNode(serverId: string): void {
  driven().delete(serverId);
}

/** For tests: what this process held in memory is gone, as after a restart. */
export function forgetHeldRestores(): void {
  driven().clear();
}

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

  const server = await ServerModel.findOneAndUpdate(
    // Never while the server moves to another host (server-move-gate).
    { _id: serverId, status: "stopped", restoringSince: null, move: null },
    { $set: { restoringSince: new Date() } },
    { returnDocument: "after" },
  ).lean<IServer>();
  if (!server) {
    const current = await ServerModel.findById(serverId).select("status restoringSince move").lean();
    if (!current) throw new Error("Server not found");
    assertNotMoving(current);
    if (current.restoringSince) throw new HttpError(409, `${RESTORE_IN_PROGRESS} already`, "RESTORE_IN_PROGRESS");
    throw badRequest("Server must be stopped to restore a backup");
  }
  driven().add(serverId);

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
  driven().delete(serverId);
  await connectDB();
  await ServerModel.updateOne({ _id: serverId }, { $unset: { restoringSince: 1 } });
}

/** A restore into a server on a node that the panel does not follow now (restoreLeftToNode). */
export interface RestoreLeftToNode {
  /** When the restore took the server. */
  since: string;
  /** How far it is, 0 to 100: as its node says now (`live`), or else the last the panel saw; null when it said nothing. */
  percent: number | null;
  /** What its job said then, as the node said it. */
  message: string | null;
  /** When the panel saw that progress. */
  at: string | null;
  /** The node runs it, and the progress is the one of now. */
  live?: true;
  /** Whether the progress is said: only to who may see the server's backups. */
  detailed: boolean;
}

/**
 * A restore into a server on a node that the panel stopped following (the
 * node was away, or the panel restarted during it; #69): it may go on there,
 * and the server stays held back until the node says it has ended. How far it
 * is, the node is asked each time; one that cannot say (it is away, or its
 * runner is from before protocol 5) leaves the last the panel saw. Null for
 * any other server.
 * `detailed`: the user may see the server's backups; others hear only that it runs.
 */
export async function restoreLeftToNode(
  server: Pick<IServer, "_id" | "host" | "restoringSince">,
  detailed = true,
): Promise<RestoreLeftToNode | null> {
  if (!server.restoringSince || !server.host || server.host === LOCAL_HOST_ID) return null;
  const id = String(server._id);
  if (drivenHere(id)) return null;
  if (!detailed) return { since: server.restoringSince.toISOString(), percent: null, message: null, at: null, detailed };
  const since = server.restoringSince.toISOString();
  const { restoreProgressOf } = await import("@/lib/nodes/remote-host");
  const now = await restoreProgressOf(server.host, id);
  if (now) {
    const { progress } = now;
    return {
      since,
      percent: progress ? Math.round(progress.percent) : null,
      message: progress?.message || null,
      at: progress ? new Date().toISOString() : null,
      live: true,
      detailed,
    };
  }
  await connectDB();
  const { AsyncJobModel } = await import("@/lib/db/models/async-job");
  // The restore's own job: the latest into this server since it took it.
  const job = await AsyncJobModel.findOne({
    type: "backup:restore",
    "payload.server.id": id,
    createdAt: { $gte: new Date(server.restoringSince.getTime() - 60_000) },
  })
    .sort({ createdAt: -1, _id: -1 })
    .select("progress message updatedAt")
    .lean<{ progress?: number; message?: string; updatedAt?: Date }>();
  const percent = typeof job?.progress === "number" && job.progress > 0 ? job.progress : null;
  return {
    since,
    percent,
    message: percent !== null && job?.message ? job.message : null,
    at: percent !== null && job?.updatedAt ? job.updatedAt.toISOString() : null,
    detailed,
  };
}

/**
 * Gives back a claim left to a node, once its node says no restore into the
 * server runs there: only that claim (taken at `since`), and only while no
 * restore of this process has taken the server again.
 */
export async function releaseLeftRestore(serverId: string, since: Date): Promise<boolean> {
  if (drivenHere(serverId)) return false;
  await connectDB();
  const result = await ServerModel.updateOne(
    { _id: serverId, restoringSince: since },
    { $unset: { restoringSince: 1 } },
  );
  return result.modifiedCount === 1;
}

/**
 * After the panel's start: no restore of the process before is under way any
 * more on this machine. A server on a node keeps its mark: the node's restore
 * may still run, and the mark is cleared when the node says it has ended
 * (backup-settle). A server whose node is gone has no restore to wait for.
 */
export async function releaseAllRestores(): Promise<void> {
  await connectDB();
  const { NodeModel } = await import("@/lib/db/models/node");
  const active = (await NodeModel.find({ state: "active" }).select("_id").lean()).map((n) => String(n._id));
  const result = await ServerModel.updateMany(
    { restoringSince: { $ne: null }, $or: [{ host: null }, { host: LOCAL_HOST_ID }, { host: { $nin: active } }] },
    { $unset: { restoringSince: 1 } },
  );
  if (result.modifiedCount > 0) {
    console.warn(
      `[server-restore] ${result.modifiedCount} server(s) were marked as being restored into when the panel stopped; the mark is cleared`,
    );
  }
}
