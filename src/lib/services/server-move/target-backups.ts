import "server-only";

import path from "node:path";
import { randomUUID } from "node:crypto";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { AsyncJobModel } from "@/lib/db/models/async-job";
import { ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { HttpError } from "@/lib/api/errors";
import type { TransferFor } from "@/host/types";
import { onHost, placeLocation, recordPath } from "@/lib/hosts";
import { archiveToCopy, passArchive, sameArchive } from "@/lib/moves/pass-through";
import { logAction } from "@/lib/services/project.service";
import type { MoveView } from "@/lib/moves/types";
import { moves, movingBack } from "./state";
import { messageOf } from "./failures";
import { archiveReferenced, hostIdOf, hostName, hostOf, reachable, toHost } from "./hosts";
import { latestMove, mayDecide } from "./record";
import { madeOnTarget, onItsSource, viewOf, wentBack } from "./view";

/**
 * Backups made on a move's target while the server was there, once the move
 * went back (#69): the user moves them back to the source, or keeps them
 * where they are. Either way nothing is lost: an archive is copied, checked
 * on both sides against the checksum written down when it was made, and its
 * record switched before the target's archive is removed; one that fails
 * stays where it was, listed with why. One process moves them back at a
 * time, under a claim on the move (targetBackupsMoving): a keep waits for its
 * end, and a process that stopped in the middle is settled at the next start
 * (settleInterruptedMoveBack), what it may have left listed; so is a claim
 * this process could not give back.
 */

export const NO_TARGET_BACKUPS = "NO_TARGET_BACKUPS";

const PANEL_WORK: TransferFor = { panelWork: true };

const NONE_WAIT = "No backups made on the target wait for a decision";

/** The move whose target backups the user decides on now, if they may. */
async function deciding(serverId: string, userId: string): Promise<IServerMove> {
  await connectDB();
  const move = await latestMove(serverId);
  // Who may not decide hears no more than that: not whether there is a move.
  const server = await ServerModel.findById(serverId).select("projectKey host").lean<IServer>();
  const of = move ?? (server ? { projectKey: server.projectKey, runId: undefined } : null);
  if (!of || !(await mayDecide(of, userId))) throw new HttpError(403, "Forbidden");
  // Only once its server is back on the source, where it stays: what was made
  // on the target is not the backups of where it lives now.
  if (!move || !wentBack(move) || move.targetBackupsKept || !(await onItsSource(move, server))) {
    throw new HttpError(409, NONE_WAIT, NO_TARGET_BACKUPS);
  }
  if (move.targetBackupsMoving) throw new HttpError(409, "The backups are being moved back now", NO_TARGET_BACKUPS);
  return move;
}

/** Not decided on, and not being moved back: the claim a decision is written under. */
const OPEN = { targetBackupsKept: { $ne: true }, targetBackupsMoving: { $exists: false } };

/**
 * The user keeps them on the target: listed no more, and nothing moves. Also
 * dismisses what moving them back could not do (said, with where a copy may
 * be left, until then).
 */
export async function keepTargetBackups(serverId: string, userId: string): Promise<MoveView> {
  const move = await deciding(serverId, userId);
  const items = await madeOnTarget(move);
  if (!items.length && !move.targetBackupsFailed?.length) throw new HttpError(409, NONE_WAIT, NO_TARGET_BACKUPS);
  const kept = await ServerMoveModel.updateOne(
    { _id: move._id, ...OPEN },
    { $set: { targetBackupsKept: true }, $unset: { targetBackupsFailed: 1 } },
  );
  if (kept.modifiedCount === 0) throw new HttpError(409, "The backups are being moved back now", NO_TARGET_BACKUPS);
  if (items.length) {
    await logAction(move.projectKey, "SERVER_MOVE_BACKUPS_KEPT", userId, {
      serverId: move.serverId.toString(),
      name: move.serverName,
      moveId: move._id.toString(),
      host: await hostName(move.to),
      count: items.length,
    }).catch((err) => console.error("[move] Could not write the audit log:", err));
  }
  const dismissed = move.targetBackupsFailed?.length ?? 0;
  if (dismissed) {
    // What moving them back left listed (with where a copy may be) is gone from the page: said in the log, with who.
    await logAction(move.projectKey, "SERVER_MOVE_BACKUPS_DISMISSED", userId, {
      serverId: move.serverId.toString(),
      name: move.serverName,
      moveId: move._id.toString(),
      host: await hostName(move.to),
      count: dismissed,
    }).catch((err) => console.error("[move] Could not write the audit log:", err));
  }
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
  if (await restoring(move)) {
    throw new HttpError(409, "A backup is being restored into the server; try again once it has ended", NO_TARGET_BACKUPS);
  }
  const items = await madeOnTarget(move);
  if (!items.length) throw new HttpError(409, NONE_WAIT, NO_TARGET_BACKUPS);
  // One at a time, and not once kept: two that ask at once, or a keep, find it taken.
  // Known as running here before the claim is written: settling never takes it for one let go.
  const run = randomUUID();
  const running = movingBack();
  running.add(run);
  const claimed = await ServerMoveModel.updateOne(
    { _id: move._id, ...OPEN },
    { $set: { targetBackupsMoving: { by: moves().driver, run, at: new Date() } } },
  ).catch((err: unknown) => {
    running.delete(run);
    throw err;
  });
  if (claimed.modifiedCount === 0) {
    running.delete(run);
    throw new HttpError(409, "The backups are being moved back now", NO_TARGET_BACKUPS);
  }
  const id = move._id.toString();
  void moveBack(move, items, userId, run)
    .catch((err: unknown) => console.error(`[move] ${id}: moving the target's backups back failed:`, messageOf(err)))
    .finally(() =>
      ServerMoveModel.updateOne({ _id: move._id, "targetBackupsMoving.run": run }, { $unset: { targetBackupsMoving: 1 } })
        .catch((err: unknown) => {
          // Let go here: the next settling gives it back (one is put on the clock).
          console.error(`[move] ${id}: the claim on moving the backups back stayed:`, messageOf(err));
          void import("./settle").then((settle) => settle.scheduleSettle());
        })
        .finally(() => running.delete(run)),
    );
  return (await viewOf(move._id, userId))!;
}

async function restoring(move: IServerMove): Promise<boolean> {
  const server = await ServerModel.findById(move.serverId).select("restoringSince").lean<{ restoringSince?: Date }>();
  return !!server?.restoringSince;
}

type Made = Awaited<ReturnType<typeof madeOnTarget>>[number];
type Failure = NonNullable<IServerMove["targetBackupsFailed"]>[number];

async function moveBack(move: IServerMove, items: Made[], userId: string, run: string): Promise<void> {
  const failed: Failure[] = [];
  const tried = new Set<string>();
  // Names its backups have on the source already: a copy never takes one.
  const there = await BackupModel.find({ serverId: move.serverId, ...onHost(move.from) })
    .select("path")
    .lean<{ path: string }[]>();
  const taken = new Set(there.map((b) => path.posix.basename(b.path)));
  let moved = 0;
  for (const backup of items) {
    // Decided otherwise meanwhile (kept, by another panel's word), or the
    // server is no longer where they go: the rest stay where they are.
    const now = await ServerMoveModel.findById(move._id).select("targetBackupsKept targetBackupsMoving").lean<IServerMove>();
    if (!now || now.targetBackupsKept || now.targetBackupsMoving?.run !== run || !(await onItsSource(move))) break;
    tried.add(backup._id.toString());
    const name = backup.filename ?? path.posix.basename(backup.path);
    try {
      await moveOne(move, backup, taken, run);
      moved++;
    } catch (err) {
      if (err instanceof KeptOnTarget) {
        moved++;
        // Said in the log too: nothing removes it without the user's word.
        console.warn(`[move] ${move._id}: ${name}: ${err.message}`);
      }
      failed.push({ backupId: backup._id, name, error: messageOf(err), ...(err instanceof KeptOnTarget ? { left: err.left } : {}) });
    } finally {
      await ServerMoveModel.updateOne({ _id: move._id, "targetBackupsMoving.run": run }, { $unset: { "targetBackupsMoving.current": 1 } });
    }
  }
  // What earlier tries said stays unless this one tried that backup again;
  // then only where an earlier try may have left a copy is still said.
  const before = (await ServerMoveModel.findById(move._id).select("targetBackupsFailed").lean<IServerMove>())?.targetBackupsFailed ?? [];
  const carried: Failure[] = [];
  for (const f of before) {
    if (!tried.has(f.backupId.toString())) carried.push(f);
    // Its place is now a record's own archive (this try's): nothing was left there.
    else if (f.left && !(await archiveReferenced(move.from, f.left))) carried.push({ ...f, error: leftByEarlierTry(f.left) });
  }
  const all = [...carried, ...failed];
  await ServerMoveModel.updateOne(
    { _id: move._id },
    all.length ? { $set: { targetBackupsFailed: all } } : { $unset: { targetBackupsFailed: 1 } },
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

/** What is said of a backup tried again, where an earlier try that was cut off may have left a copy. */
function leftByEarlierTry(left: string): string {
  return `An earlier try that was cut off may have left a copy without a record on the source (${left})`;
}

/** Moved back, its record on the source; only its old copy stayed on the target (said why, and where). */
class KeptOnTarget extends Error {
  constructor(
    message: string,
    readonly left: string,
  ) {
    super(message);
  }
}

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
async function moveOne(move: IServerMove, backup: Made, taken: Set<string>, run: string): Promise<void> {
  const source = hostOf(move.from);
  const target = hostOf(move.to);
  const from = placeLocation(move.to, backup.path);
  const name = path.posix.basename(from);
  const sum = archiveToCopy(await target.transfer.checksumArchive(from), backup.sha256);
  if (!sum) throw new Error(`The backup ${name} on the target is not the one that was made: its checksum differs`);
  // Nor over an archive there that no record names (one an interrupted try left): another name.
  let toPath = recordPath(move.from, `${move.serverId.toString()}/${uniqueName(name, taken)}`);
  while ((await source.backups.size(placeLocation(move.from, toPath))) !== null) {
    toPath = recordPath(move.from, `${move.serverId.toString()}/${uniqueName(name, taken)}`);
  }
  const to = placeLocation(move.from, toPath);
  // Written before the copy: a panel that stops in the middle of it is known by it at the next start.
  await ServerMoveModel.updateOne(
    { _id: move._id, "targetBackupsMoving.run": run },
    { $set: { "targetBackupsMoving.current": { backupId: backup._id, name, from: backup.path, to: toPath } } },
  );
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
  // A restore that began before the switch may still read it there: then it
  // stays, listed. Into its server, or this very backup into any server.
  if ((await restoring(move)) || (await restoreReads(backup))) {
    throw new KeptOnTarget(`Moved back; its old copy on the target was kept, as a restore ran meanwhile (${from})`, from);
  }
  if (!(await archiveReferenced(move.to, backup.path))) {
    try {
      await target.backups.remove(from);
    } catch (err) {
      throw new KeptOnTarget(`Moved back; its old copy on the target could not be removed (${from}): ${messageOf(err)}`, from);
    }
  }
}

/** Whether a restore of the backup (into any server) has not ended: it may read the archive where it was. */
async function restoreReads(backup: Made): Promise<boolean> {
  return !!(await AsyncJobModel.exists({
    type: "backup:restore",
    status: { $in: ["pending", "running"] },
    "payload.backupId": backup._id.toString(),
  }));
}

/**
 * At a start, and whenever moves are settled (settleMoves): a claim on moving
 * backups back that a process which is gone held, or one of this process
 * whose moving back has ended but whose release failed. The archive it was
 * at may have left a copy without a record on the source (copied, not
 * switched), or its old copy on the target (switched, not removed): listed,
 * with where, until the user dismisses it. Nothing is removed.
 */
export async function settleInterruptedMoveBack(driver: string): Promise<void> {
  const stale = await ServerMoveModel.find({
    $or: [
      { "targetBackupsMoving.by": { $exists: true, $ne: driver } },
      { "targetBackupsMoving.by": driver, "targetBackupsMoving.run": { $nin: [...movingBack()] } },
    ],
  })
    .select("targetBackupsMoving from to")
    .lean<IServerMove[]>();
  for (const move of stale) {
    const claim = move.targetBackupsMoving!;
    // Begun here while this pass looked: known as running before its claim was written.
    if (claim.by === driver && claim.run && movingBack().has(claim.run)) continue;
    const at = claim.current;
    let entry: Failure | undefined;
    if (at) {
      const record = await BackupModel.findById(at.backupId).select("host path").lean<{ host?: string; path: string }>();
      const switched = !!record && hostIdOf(record) === move.from && record.path === at.to;
      entry = switched
        ? {
            backupId: at.backupId,
            name: at.name,
            error: `Moved back, but the panel stopped before its old copy on the target was removed: it may still be there (${at.from})`,
            left: at.from,
          }
        : {
            backupId: at.backupId,
            name: at.name,
            error: `Not moved back: the panel stopped in the middle of it, and a copy without a record may be left on the source (${at.to})`,
            left: at.to,
          };
      console.warn(`[move] ${move._id}: moving a backup back was interrupted: ${entry.error}`);
    }
    await ServerMoveModel.updateOne(
      {
        _id: move._id,
        "targetBackupsMoving.by": claim.by,
        "targetBackupsMoving.run": claim.run ?? { $exists: false },
      },
      { $unset: { targetBackupsMoving: 1 }, ...(entry ? { $push: { targetBackupsFailed: entry } } : {}) },
    );
  }
}
