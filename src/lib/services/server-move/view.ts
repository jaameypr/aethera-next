import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { HostEmptyRunModel } from "@/lib/db/models/host-empty-run";
import { NodeModel } from "@/lib/db/models/node";
import { MOVES_IN_FLIGHT, ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { isOnline } from "@/lib/nodes/presence";
import { checkPermission } from "@/lib/services/permission-check";
import type { MoveHostView, MoveView } from "@/lib/moves/types";
import { MOVE_FAILED } from "./failures";
import { reachOf } from "./routing";
import { givingUp } from "./state";
import { AWAITING, awaitsConfirmation, mayDecide, latestMove, leftOn, waitsForMark } from "./record";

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
    runId: move.runId?.toString() ?? null,
    ...(await reachOf(move)),
  };
}

const GIVEN_UP_SHOWN_MS = 7 * 24 * 60 * 60_000;

/** The server's latest move as its page shows it; null when there is none worth showing. */
export async function moveView(serverId: string, userId: string): Promise<MoveView | null> {
  await connectDB();
  const move = await latestMove(serverId);
  if (!move) return null;
  if (move.state === "confirmed") {
    // A given-up confirmation shows what it left, for a while.
    const at = move.finishedAt ?? move.updatedAt;
    if (!move.givenUp || !at || Date.now() - at.getTime() > GIVEN_UP_SHOWN_MS) return null;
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
