import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { HostEmptyRunModel } from "@/lib/db/models/host-empty-run";
import { NodeModel } from "@/lib/db/models/node";
import { MOVES_IN_FLIGHT, ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { BackupModel, type IBackup } from "@/lib/db/models/backup";
import { LOCAL_HOST_ID, onHost } from "@/lib/hosts";
import { isOnline } from "@/lib/nodes/presence";
import { checkPermission } from "@/lib/services/permission-check";
import type { MoveHostView, MoveTargetBackupsView, MoveView } from "@/lib/moves/types";
import { MOVE_FAILED } from "./failures";
import { reachOf } from "./routing";
import { copiedBytes, givingUp, movingBack } from "./state";
import { reachable } from "./hosts";
import { AWAITING, awaitsConfirmation, mayDecide, latestMove, leftOn, waitGivable, waitsForMark } from "./record";

/** What others ask: moves under way or waiting, and a server's latest move as its page shows it. */

/** Moves (and runs of "empty this host") under way: the self-update waits for them. */
export async function activeMoveCount(): Promise<number> {
  await connectDB();
  const [moving, runs] = await Promise.all([
    ServerMoveModel.countDocuments(MOVES_IN_FLIGHT),
    HostEmptyRunModel.countDocuments({ state: { $in: ["running", "stopping", "confirming"] } }),
  ]);
  return moving + runs;
}

/**
 * Leftovers of moves that wait for a confirmation or a cleanup: copies left
 * behind on a host, and archives of deleted servers a run moved (for the
 * panel move's checks).
 */
export async function movesAwaitingConfirmation(): Promise<number> {
  await connectDB();
  // A run of a node that was revoked (or removed) since has nothing left there to remove.
  const revoked = (await NodeModel.find({ state: { $in: ["revoked", "removed"] } }).select("_id").lean()).map((n) =>
    n._id.toString(),
  );
  const [moves, runs] = await Promise.all([
    ServerMoveModel.countDocuments({
      $or: [{ state: "confirming" }, ...AWAITING.$or, { pending: { $ne: [] } }],
    }),
    HostEmptyRunModel.countDocuments({
      from: { $nin: revoked },
      state: { $in: ["stopped", "done", "interrupted", "confirming"] },
      items: { $elemMatch: { kind: "backup", state: "moved", removed: { $ne: true } } },
    }),
  ]);
  return moves + runs;
}

async function hostView(id: string): Promise<MoveHostView> {
  if (id === LOCAL_HOST_ID) return { id, name: null, online: true };
  const node = await NodeModel.findById(id).select("name").lean<{ name?: string }>();
  return { id, name: node?.name ?? null, online: isOnline(id) };
}

const FAILED_SHOWN_MS = 24 * 60 * 60_000;

export async function viewOf(moveId: mongoose.Types.ObjectId | string, userId: string): Promise<MoveView | null> {
  const move = await ServerMoveModel.findById(moveId).lean<IServerMove>();
  if (!move) return null;
  const [from, to] = await Promise.all([hostView(move.from), hostView(move.to)]);
  const waiting = awaitsConfirmation(move);
  const may = await mayDecide(move, userId);
  const stuck = (move.state === "reverting" || move.state === "confirming") && !!move.error;
  const givingUpNow = givingUp().has(move._id.toString());
  const left =
    waiting || move.state === "confirming"
      ? {
          host: leftOn(move) === move.from ? from : to,
          bytes: move.leftBytes ?? null,
          backups: move.backups.filter((b) => b.copied).length,
        }
      : null;
  return {
    id: move._id.toString(),
    state: move.state,
    step: move.step,
    from,
    to,
    wasRunning: move.wasRunning,
    ...(move.port ? { port: move.port } : {}),
    startedAt: move.createdAt.toISOString(),
    finishedAt: move.finishedAt?.toISOString() ?? null,
    error: move.error ?? null,
    errorCode: move.errorCode ?? (move.error ? MOVE_FAILED : null),
    errorParams: move.errorParams ?? null,
    notRestarted: move.notRestarted ?? false,
    notRestartedCode: move.notRestartedCode ?? null,
    backByName: !!move.previousRoute?.name,
    waitingFor: move.state === "moving" && move.waitingFor ? await hostView(move.waitingFor) : null,
    copy: copyOf(move),
    logLines: move.logLines ?? [],
    left,
    pending: move.pending,
    canConfirm: waiting && may && move.pending.length === 0 && (leftOn(move) === move.from ? from : to).online,
    canRevert: move.state === "moved" && may && move.pending.length === 0 && move.asideOnSource && from.online && to.online,
    // Given up already: it ends once the try that runs now has ended.
    givingUp: givingUpNow,
    canGiveUp: stuck && !givingUpNow && (await checkPermission(userId, "nodes.manage")),
    canMarkAgain:
      waitsForMark(move) && !givingUpNow && !move.driver?.startsWith("given-up-") && to.online &&
      (await checkPermission(userId, "nodes.manage")),
    givenUp: move.givenUp
      ? { host: await hostView(move.givenUp.host), folder: move.givenUp.folder ?? null, archives: move.givenUp.archives }
      : null,
    canGiveUpWait: waitGivable(move).length > 0 && (await checkPermission(userId, "nodes.manage")),
    waitGivenUp: await Promise.all(
      (move.waitGivenUp ?? []).map(async (w) => ({
        cleanup: w.cleanup,
        host: await hostView(w.host),
        folder: w.folder ?? null,
        archives: w.archives ?? [],
        at: w.at.toISOString(),
      })),
    ),
    targetBackups: await targetBackupsOf(move, may),
    runId: move.runId?.toString() ?? null,
    ...(await reachOf(move)),
  };
}

/** Whether the move went back: its server is on its source again, as before it (and stays there). */
export function wentBack(move: Pick<IServerMove, "state" | "revertedBy">): boolean {
  return move.state === "reverted" || ((move.state === "confirming" || move.state === "confirmed") && !!move.revertedBy);
}

/**
 * The server's backups made on the target while it was there, after the
 * move went back: on the target, made since the move began, and none of the
 * move's own copies.
 */
export async function madeOnTarget(move: IServerMove): Promise<IBackup[]> {
  return BackupModel.find({
    serverId: move.serverId,
    ...onHost(move.to),
    status: "completed",
    _id: { $nin: move.backups.map((b) => b.backupId) },
    createdAt: { $gte: move.createdAt },
  })
    .sort({ createdAt: 1, _id: 1 })
    .lean<IBackup[]>();
}

/** MoveView.targetBackups: null when the move did not go back, the user decided, or there are none. */
export async function targetBackupsOf(move: IServerMove, may: boolean): Promise<MoveTargetBackupsView | null> {
  if (!wentBack(move) || move.targetBackupsKept) return null;
  const moving = movingBack().has(move._id.toString());
  const items = await madeOnTarget(move);
  const failed = (move.targetBackupsFailed ?? []).map((f) => ({ name: f.name, error: f.error }));
  // What could not be moved, or whose old copy stayed on the target, stays said until the user saw it.
  if (!items.length && !moving && !failed.length) return null;
  return {
    items: items.map((b) => ({
      id: b._id.toString(),
      name: b.filename ?? b.name,
      size: typeof b.size === "number" ? b.size : null,
      createdAt: b.createdAt.toISOString(),
    })),
    moving,
    canMoveBack: may && !moving && items.length > 0 && reachable(move.from) && reachable(move.to),
    canKeep: may && !moving && (items.length > 0 || failed.length > 0),
    failed,
  };
}

/** While its copy goes on: bytes of its files and backups that passed so far, of all of them. */
function copyOf(move: IServerMove): MoveView["copy"] {
  if (move.state !== "moving" || (move.step !== "copying" && move.step !== "backups") || !move.listing) return null;
  const folder = move.listing.bytes;
  const total = folder + move.backups.reduce((all, b) => all + (b.size ?? 0), 0);
  // Not copied in this process (yet): as far as the step says.
  const copied =
    copiedBytes().get(move._id.toString()) ??
    (move.step === "backups" ? folder + move.backups.reduce((all, b) => all + (b.copied ? (b.size ?? 0) : 0), 0) : 0);
  return { bytes: Math.min(copied, total), total };
}

const GIVEN_UP_SHOWN_MS = 7 * 24 * 60 * 60_000;

/** The server's latest move as its page shows it; null when there is none worth showing. */
export async function moveView(serverId: string, userId: string): Promise<MoveView | null> {
  await connectDB();
  const move = await latestMove(serverId);
  if (!move) return null;
  if (move.state === "confirmed") {
    // A given-up confirmation, or a wait given up, shows what it left, for a
    // while; a going back confirmed since, the backups made on the target
    // until the user decided on them.
    const at = move.finishedAt ?? move.confirmedAt ?? move.updatedAt;
    const left = !!move.givenUp || !!move.waitGivenUp?.length;
    const recent = !!at && Date.now() - at.getTime() <= GIVEN_UP_SHOWN_MS;
    if (!(left && recent) && !(await targetBackupsOf(move, false))) return null;
  }
  if (
    move.state === "failed" &&
    !move.pending.length &&
    !move.asideOnTarget &&
    move.finishedAt &&
    Date.now() - move.finishedAt.getTime() > FAILED_SHOWN_MS
  ) {
    return null;
  }
  return viewOf(move._id, userId);
}
