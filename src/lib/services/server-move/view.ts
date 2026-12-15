import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { HostEmptyRunModel } from "@/lib/db/models/host-empty-run";
import { NodeModel } from "@/lib/db/models/node";
import { MOVES_IN_FLIGHT, ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { BackupModel, type IBackup } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { LOCAL_HOST_ID, onHost } from "@/lib/hosts";
import { isOnline } from "@/lib/nodes/presence";
import { checkPermission } from "@/lib/services/permission-check";
import { getServerUserContext } from "@/lib/services/server-access";
import type { MoveHostView, MoveTargetBackupsView, MoveView } from "@/lib/moves/types";
import { MOVE_FAILED } from "./failures";
import { reachOf } from "./routing";
import { copiedBytes, givingUp } from "./state";
import { hostIdOf, reachable } from "./hosts";
import {
  AWAITING,
  awaitsConfirmation,
  mayDecide,
  latestMove,
  leftOn,
  waitGivable,
  waitedFor,
  waitsForMark,
} from "./record";

/** What others ask: moves under way or waiting, and a server's latest move as its page shows it. */

/** Moves (and runs of "empty this host") under way: a move of the panel waits for them. */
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

type ServerSeen = Pick<IServer, "_id" | "projectKey" | "access" | "host">;

/** Whether the user may see the server's backups (as its list of backups asks: server.backups). */
async function seesServerBackups(server: ServerSeen | null, userId: string): Promise<boolean> {
  if (!server) return false;
  const { isOwner, permissions } = await getServerUserContext(server as IServer, userId);
  return isOwner || permissions.includes("server.backups");
}

export async function viewOf(moveId: mongoose.Types.ObjectId | string, userId: string): Promise<MoveView | null> {
  const move = await ServerMoveModel.findById(moveId).lean<IServerMove>();
  if (!move) return null;
  const [from, to] = await Promise.all([hostView(move.from), hostView(move.to)]);
  const waiting = awaitsConfirmation(move);
  const may = await mayDecide(move, userId);
  const server = await ServerModel.findById(move.serverId).select("projectKey access host").lean<ServerSeen>();
  const managesNodes = await checkPermission(userId, "nodes.manage");
  // Names of backups, and what moving them failed with, only for who may see
  // them (or decide, or remove what is left on a host): others get counts.
  let sees: Promise<boolean> | undefined;
  const seesBackups = () => (sees ??= may || managesNodes ? Promise.resolve(true) : seesServerBackups(server, userId));
  const givable = waitGivable(move);
  const canGiveUpWait = givable.length > 0 && managesNodes;
  const waitHosts = canGiveUpWait ? [...new Set(givable.map((cleanup) => waitedFor(move, cleanup)!))] : [];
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
    canGiveUp: stuck && !givingUpNow && managesNodes,
    canMarkAgain:
      waitsForMark(move) && !givingUpNow && !move.driver?.startsWith("given-up-") && to.online && managesNodes,
    givenUp: move.givenUp
      ? {
          host: await hostView(move.givenUp.host),
          folder: move.givenUp.folder ?? null,
          // The archives' names are the server's backups': who may not see those sees how many.
          archives: move.givenUp.archives.length && (await seesBackups()) ? move.givenUp.archives : [],
          archiveCount: move.givenUp.archives.length,
        }
      : null,
    canGiveUpWait,
    giveUpWaitHosts: waitHosts.map((id) => (id === move.from ? from : to)),
    waitGivenUp: await Promise.all(
      (move.waitGivenUp ?? []).map(async (w) => ({
        cleanup: w.cleanup,
        host: await hostView(w.host),
        folder: w.folder ?? null,
        archives: w.archives?.length && (await seesBackups()) ? w.archives : [],
        archiveCount: w.archives?.length ?? 0,
        at: w.at.toISOString(),
      })),
    ),
    targetBackups: await targetBackupsOf(move, { may, seesBackups }, server),
    runId: move.runId?.toString() ?? null,
    ...(await reachOf(move)),
  };
}

/**
 * Whether the move went back: its server ended on its source again, to stay
 * there (going back ended, or a failure past the switch returned it). Not a
 * going back that was given up before its switch: the server stayed on the
 * target. A "reverted" one without the time ended so before it was kept.
 */
export function wentBack(move: Pick<IServerMove, "state" | "backOnSourceAt">): boolean {
  return !!move.backOnSourceAt || move.state === "reverted";
}

/**
 * The server's backups made on the target while it was there, after the
 * move went back: on the target, made since the move began and before the
 * server was back on its source, and none of the move's own copies.
 */
export async function madeOnTarget(move: IServerMove): Promise<IBackup[]> {
  const until = move.backOnSourceAt ?? move.finishedAt;
  return BackupModel.find({
    serverId: move.serverId,
    ...onHost(move.to),
    status: "completed",
    _id: { $nin: move.backups.map((b) => b.backupId) },
    createdAt: { $gte: move.createdAt, ...(until ? { $lte: until } : {}) },
  })
    .sort({ createdAt: 1, _id: 1 })
    .lean<IBackup[]>();
}

/** Whether the server is on the move's source: where going back put it, and its backups go. */
export async function onItsSource(move: Pick<IServerMove, "serverId" | "from">, server?: Pick<IServer, "host"> | null) {
  const on = server === undefined ? await ServerModel.findById(move.serverId).select("host").lean<IServer>() : server;
  return !!on && hostIdOf(on) === move.from;
}

/**
 * MoveView.targetBackups: null when the move did not go back, the user
 * decided, the server is not on its source, or there are none. `viewer`:
 * who asks (none: only whether there is anything).
 */
export async function targetBackupsOf(
  move: IServerMove,
  viewer: { may: boolean; seesBackups: () => Promise<boolean> } | null,
  server?: Pick<IServer, "host"> | null,
): Promise<MoveTargetBackupsView | null> {
  if (!wentBack(move) || move.targetBackupsKept) return null;
  if (!(await onItsSource(move, server))) return null;
  const moving = !!move.targetBackupsMoving;
  const items = await madeOnTarget(move);
  const failed = (move.targetBackupsFailed ?? []).map((f) => ({ id: f.backupId.toString(), name: f.name, error: f.error }));
  // What could not be moved, or whose old copy stayed on the target, stays said until the user saw it.
  if (!items.length && !moving && !failed.length) return null;
  const may = !!viewer?.may;
  const detailed = !!viewer && (await viewer.seesBackups());
  // Who sees only how many: with none left, and none moving, nothing to say.
  if (viewer && !detailed && !items.length && !moving) return null;
  return {
    items: detailed
      ? items.map((b) => ({
          id: b._id.toString(),
          name: b.filename ?? b.name,
          size: typeof b.size === "number" ? b.size : null,
          createdAt: b.createdAt.toISOString(),
        }))
      : [],
    count: items.length,
    moving,
    canMoveBack: may && !moving && items.length > 0 && reachable(move.from) && reachable(move.to),
    canKeep: may && !moving && (items.length > 0 || failed.length > 0),
    failed: detailed ? failed : [],
  };
}

/** While its copy goes on: bytes of its files and backups that passed so far, of all of them. */
function copyOf(move: IServerMove): MoveView["copy"] {
  if (move.state !== "moving" || (move.step !== "copying" && move.step !== "backups") || !move.listing) return null;
  const folder = move.listing.bytes;
  // A backup's size is known once its copy begins (a record from before
  // sizes were kept has none): until then there is no total.
  const known = move.backups.every((b) => typeof b.size === "number");
  const total = known ? folder + move.backups.reduce((all, b) => all + (b.size ?? 0), 0) : null;
  // Not copied in this process (yet): as far as the step says.
  const copied =
    copiedBytes().get(move._id.toString()) ??
    (move.step === "backups" ? folder + move.backups.reduce((all, b) => all + (b.copied ? (b.size ?? 0) : 0), 0) : 0);
  return { bytes: total === null ? copied : Math.min(copied, total), total };
}

const GIVEN_UP_SHOWN_MS = 7 * 24 * 60 * 60_000;

const within = (at: Date | undefined, ms: number) => !!at && Date.now() - at.getTime() <= ms;

/** The server's latest move as its page shows it; null when there is none worth showing. */
export async function moveView(serverId: string, userId: string): Promise<MoveView | null> {
  await connectDB();
  const move = await latestMove(serverId);
  if (!move) return null;
  // What a wait given up left is shown for a while from the latest give-up
  // (a host that stayed away long is given up long after the move ended).
  const waitGivenUpAt = (move.waitGivenUp ?? []).reduce<Date | undefined>(
    (latest, w) => (!latest || w.at > latest ? w.at : latest),
    undefined,
  );
  const waitLeft = within(waitGivenUpAt, GIVEN_UP_SHOWN_MS);
  // Shown then only for the backups made on the target, as far as this user is told of them.
  let onlyTargetBackups = false;
  if (move.state === "confirmed") {
    // A given-up confirmation shows what it left, for a while; a going back
    // confirmed since, the backups made on the target until the user decided on them.
    const givenUp = !!move.givenUp && within(move.finishedAt ?? move.confirmedAt ?? move.updatedAt, GIVEN_UP_SHOWN_MS);
    onlyTargetBackups = !givenUp && !waitLeft;
  }
  if (
    move.state === "failed" &&
    !move.pending.length &&
    !move.asideOnTarget &&
    move.finishedAt &&
    !within(move.finishedAt, FAILED_SHOWN_MS) &&
    !waitLeft
  ) {
    onlyTargetBackups = true;
  }
  if (onlyTargetBackups && !(await targetBackupsOf(move, null))) return null;
  const view = await viewOf(move._id, userId);
  return onlyTargetBackups && !view?.targetBackups ? null : view;
}
