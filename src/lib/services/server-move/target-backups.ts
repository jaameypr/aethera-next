import "server-only";

import path from "node:path";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { ServerModel } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { HttpError } from "@/lib/api/errors";
import type { TransferFor } from "@/host/types";
import { onHost, placeLocation, recordPath } from "@/lib/hosts";
import { archiveToCopy, passArchive, sameArchive } from "@/lib/moves/pass-through";
import { logAction } from "@/lib/services/project.service";
import type { MoveView } from "@/lib/moves/types";
import { movingBack } from "./state";
import { messageOf } from "./failures";
import { archiveReferenced, hostName, hostOf, reachable, toHost } from "./hosts";
import { latestMove, mayDecide } from "./record";
import { madeOnTarget, viewOf, wentBack } from "./view";

/**
 * Backups made on a move's target while the server was there, once the move
 * went back (#69): the user moves them back to the source, or keeps them
 * where they are. Either way nothing is lost: an archive is copied, checked
 * on both sides against the checksum written down when it was made, and its
 * record switched before the target's archive is removed; one that fails
 * stays where it was, listed with why.
 */

export const NO_TARGET_BACKUPS = "NO_TARGET_BACKUPS";

const PANEL_WORK: TransferFor = { panelWork: true };

/** The move whose target backups the user decides on now, if they may. */
async function deciding(serverId: string, userId: string): Promise<IServerMove> {
  await connectDB();
  const move = await latestMove(serverId);
  if (!move) throw new HttpError(409, "No backups made on the target wait for a decision", NO_TARGET_BACKUPS);
  // Who may not decide hears no more of the move than that.
  if (!(await mayDecide(move, userId))) throw new HttpError(403, "Forbidden");
  if (!wentBack(move) || move.targetBackupsKept) {
    throw new HttpError(409, "No backups made on the target wait for a decision", NO_TARGET_BACKUPS);
  }
  if (movingBack().has(move._id.toString())) {
    throw new HttpError(409, "The backups are being moved back now", NO_TARGET_BACKUPS);
  }
  return move;
}

/** The user keeps them on the target: listed no more, and nothing moves. */
export async function keepTargetBackups(serverId: string, userId: string): Promise<MoveView> {
  const move = await deciding(serverId, userId);
  const items = await madeOnTarget(move);
  // Also what moving them back could not move: kept, it is said no more.
  if (!items.length && !move.targetBackupsFailed?.length) {
    throw new HttpError(409, "No backups made on the target wait for a decision", NO_TARGET_BACKUPS);
  }
  await ServerMoveModel.updateOne({ _id: move._id }, { $set: { targetBackupsKept: true }, $unset: { targetBackupsFailed: 1 } });
  await logAction(move.projectKey, "SERVER_MOVE_BACKUPS_KEPT", userId, {
    serverId: move.serverId.toString(),
    name: move.serverName,
    moveId: move._id.toString(),
    host: await hostName(move.to),
    count: items.length,
  }).catch((err) => console.error("[move] Could not write the audit log:", err));
  return (await viewOf(move._id, userId))!;
}

/**
 * Starts moving them back to the source; the answer says it runs (the page
 * follows it). Refused while the server is restored: a restore may read one
 * of them on the target.
 */
export async function moveTargetBackups(serverId: string, userId: string): Promise<MoveView> {
  const move = await deciding(serverId, userId);
  if (!reachable(move.from) || !reachable(move.to)) {
    throw new HttpError(503, "Both hosts must be reachable to move the backups back", "HOST_UNREACHABLE");
  }
  const server = await ServerModel.findById(move.serverId).select("restoringSince").lean<{ restoringSince?: Date }>();
  if (server?.restoringSince) {
    throw new HttpError(409, "A backup is being restored into the server; try again once it has ended", NO_TARGET_BACKUPS);
  }
  const items = await madeOnTarget(move);
  if (!items.length) throw new HttpError(409, "No backups made on the target wait for a decision", NO_TARGET_BACKUPS);
  const id = move._id.toString();
  movingBack().add(id);
  void moveBack(move, items, userId)
    .catch((err: unknown) => console.error(`[move] ${id}: moving the target's backups back failed:`, messageOf(err)))
    .finally(() => movingBack().delete(id));
  return (await viewOf(move._id, userId))!;
}

type Made = Awaited<ReturnType<typeof madeOnTarget>>[number];

async function moveBack(move: IServerMove, items: Made[], userId: string): Promise<void> {
  const failed: { backupId: Made["_id"]; name: string; error: string }[] = [];
  // Names its backups have on the source already: a copy never takes one.
  const there = await BackupModel.find({ serverId: move.serverId, ...onHost(move.from) })
    .select("path")
    .lean<{ path: string }[]>();
  const taken = new Set(there.map((b) => path.posix.basename(b.path)));
  let moved = 0;
  for (const backup of items) {
    const name = backup.filename ?? path.posix.basename(backup.path);
    try {
      await moveOne(move, backup, taken);
      moved++;
    } catch (err) {
      if (err instanceof KeptOnTarget) moved++;
      failed.push({ backupId: backup._id, name, error: messageOf(err) });
    }
  }
  await ServerMoveModel.updateOne(
    { _id: move._id },
    failed.length ? { $set: { targetBackupsFailed: failed } } : { $unset: { targetBackupsFailed: 1 } },
  );
  if (moved) {
    await logAction(move.projectKey, "SERVER_MOVE_BACKUPS_BACK", userId, {
      serverId: move.serverId.toString(),
      name: move.serverName,
      moveId: move._id.toString(),
      from: await hostName(move.to),
      to: await hostName(move.from),
      count: moved,
    }).catch((err) => console.error("[move] Could not write the audit log:", err));
  }
}

/** Moved back, its record on the source; only its old copy stayed on the target (said why). */
class KeptOnTarget extends Error {}

function uniqueName(name: string, taken: Set<string>): string {
  let candidate = name;
  const dot = name.indexOf(".", 1);
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; taken.has(candidate); n++) candidate = `${stem}-${n}${ext}`;
  taken.add(candidate);
  return candidate;
}

/** One archive: copied, checked on both sides, its record switched, then the target's removed. */
async function moveOne(move: IServerMove, backup: Made, taken: Set<string>): Promise<void> {
  const source = hostOf(move.from);
  const target = hostOf(move.to);
  const from = placeLocation(move.to, backup.path);
  const name = path.posix.basename(from);
  const sum = archiveToCopy(await target.transfer.checksumArchive(from), backup.sha256);
  if (!sum) throw new Error(`The backup ${name} on the target is not the one that was made: its checksum differs`);
  const toPath = recordPath(move.from, `${move.serverId.toString()}/${uniqueName(name, taken)}`);
  const to = placeLocation(move.from, toPath);
  const opened = await target.backups.open(from, PANEL_WORK);
  // Hashed as it passes: the source's checksum alone is not taken on its word.
  const passing = passArchive(opened.stream);
  try {
    await source.backups.receive(to, passing.stream, { size: opened.size, by: PANEL_WORK });
  } catch (err) {
    await passing.stop();
    throw err;
  }
  if (!sameArchive(passing.seen(), sum) || !sameArchive(await source.transfer.checksumArchive(to), sum)) {
    // What just arrived is this copy's own: receive never writes over an archive.
    await source.backups.remove(to).catch(() => {});
    throw new Error(`The copy of the backup ${name} on the source is not the same as the target's`);
  }
  const switched = await BackupModel.updateOne(
    { _id: backup._id, ...onHost(move.to), path: backup.path },
    toHost(move.from, { set: { path: toPath } }),
  );
  if (switched.matchedCount === 0) {
    // Deleted or changed meanwhile: the copy is no one's, the target's archive stays.
    if (!(await archiveReferenced(move.from, toPath))) await source.backups.remove(to).catch(() => {});
    throw new Error(`The backup ${name} changed meanwhile`);
  }
  // A restore that began before the switch may still read it there: then it stays, listed.
  const server = await ServerModel.findById(move.serverId).select("restoringSince").lean<{ restoringSince?: Date }>();
  if (server?.restoringSince) {
    throw new KeptOnTarget(`Moved back; its old copy on the target was kept, as a restore ran meanwhile (${from})`);
  }
  if (!(await archiveReferenced(move.to, backup.path))) {
    try {
      await target.backups.remove(from);
    } catch (err) {
      throw new KeptOnTarget(`Moved back; its old copy on the target could not be removed (${from}): ${messageOf(err)}`);
    }
  }
}
