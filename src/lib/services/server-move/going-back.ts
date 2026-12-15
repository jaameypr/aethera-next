import "server-only";

import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove, type MoveCleanup } from "@/lib/db/models/server-move";
import { HttpError, badRequest, notFound, routingNeedsUpdate } from "@/lib/api/errors";
import { isHostError } from "@/host/errors";
import { saysMarkLost } from "@/host/rules/move-mark";
import { assertPortsFree } from "@/lib/services/port-check.service";
import { isPortKeyTaken, markKeys, portTakenRefusal, settleKeys } from "@/lib/services/port-reservations";
import { assertMoveNamesFree, withServerNamesLock } from "@/lib/services/server-folders.service";
import { checkPermission } from "@/lib/services/permission-check";
import { logAction } from "@/lib/services/project.service";
import { startForMove, stopForMove } from "@/lib/services/server.service";
import type { MoveView } from "@/lib/moves/types";
import { speaksRouting } from "@/lib/routing/routes-sync";
import { proxyKindsOn } from "@/lib/routing/proxy";
import { assertHostRoutes, assertRouteQuota, assertRouteRoom } from "@/lib/routing/server-routing.service";
import { HOLDS_MARK, givingUp, moves } from "./state";
import { beingGivenUp } from "./give-up";
import {
  Abandoned,
  moveFailure,
  StartFailed,
  failureOf,
  unreachable,
  messageOf,
  MOVE_PENDING,
  routedServerMove,
  failureFields,
  NO_REASON,
  MOVE_MARK_MISSING,
  PORT_TAKEN,
} from "./failures";
import {
  hostOf,
  reachable,
  hostIdOf,
  hostRevoked,
  assertReachable,
  targetFolder,
  serverToHost,
  refOf,
  hostName,
  syncLater,
  switchBackups,
} from "./hosts";
import { assertGamePort, onSource, portsAfter, syncHosts } from "./routing";
import { save, clearMark, audit, mayDecide, latestMove, waitsForMark, markableAsRead, markedOn } from "./record";
import { drive } from "./drive";
import {
  removeCopies,
  putBackNowOrOwe,
  restartOnSource,
  portsHeldByOthers,
  removeServerContainers,
  leftOnTarget,
  setAsideOnTarget,
} from "./cleanup";
import { scheduleSettle } from "./settle";
import { viewOf } from "./view";

/**
 * Going back: to the source after a failure past the switch, to the state
 * before the move on a user's word, and on again once a folder that lost the
 * move's mark is marked again.
 */

/** A failure after the switch: everything goes back to the source, which was never touched. */
export async function returnToSource(move: IServerMove, err: unknown): Promise<void> {
  const lines = err instanceof StartFailed ? err.lines : undefined;
  await save(
    move,
    { step: "returning", ...failureFields(failureOf(err)), ...(lines ? { logLines: lines } : {}) },
    { $unset: { waitingFor: 1 } },
  );
  const fresh = await ServerModel.findById(move.serverId).select("containerId host").lean();
  if (fresh?.containerId && hostIdOf(fresh) === move.to) await save(move, { targetContainerId: fresh.containerId });
  const again = await ServerMoveModel.findById(move._id);
  if (!again || again.driver !== move.driver) throw new Abandoned();
  await finishReturn(again);
}

export async function finishReturn(move: IServerMove): Promise<void> {
  const pending = new Set<MoveCleanup>(move.pending);
  const ref = refOf(move);
  const target = hostOf(move.to);
  const targetGone = await hostRevoked(move.to);

  if (move.startedOnTarget && !targetGone) {
    if (reachable(move.to)) {
      await removeServerContainers(target, ref, move.targetContainerId).catch(() => pending.add("removeTargetContainer"));
    } else {
      pending.add("removeTargetContainer");
    }
  }

  // The record back: the server, with its route or port there and the ports
  // it publishes there reserved, then each archive. The source kept its name
  // for it meanwhile (server-routing).
  const current = await ServerModel.findById(move.serverId).select("route proxySetUp proxyStillOn port rconPort").lean<IServer>();
  const back = onSource(move, current);
  const switched = await serverToHost(
    markedOn(move, move.to),
    move.from,
    move,
    {
      set: { status: "stopped", ...back.set },
      unset: { containerId: 1, containerStatus: 1, crash: 1, nodeReports: 1, ...back.unset },
    },
    { list: portsAfter(current, back), taken: "without" },
  );
  // Without a port another server reserved there meanwhile: never started on it (restartOnSource).
  if (switched.leftOut.length) {
    await save(move, { portsLeftOut: switched.leftOut });
    move.portsLeftOut = switched.leftOut;
  }
  await switchBackups(move, "back");
  await syncHosts(move);

  // The target's folder: once in place it is set aside there for the
  // confirmation, with the archive copies; before, only the move's own copy
  // is there, and goes.
  let asideOnTarget = move.asideOnTarget;
  let leftBytes = move.leftBytes;
  if (!targetGone) {
    if (move.placed) {
      if (reachable(move.to)) {
        try {
          await setAsideOnTarget(move);
          asideOnTarget = true;
          leftBytes = await leftOnTarget(move);
        } catch {
          pending.add("setAsideOnTarget");
        }
      } else {
        pending.add("setAsideOnTarget");
      }
    } else if (reachable(move.to)) {
      await target.transfer.discardReceived(move._id.toString()).catch(() => pending.add("discardStaging"));
      await removeCopies(move).catch(() => pending.add("removeCopies"));
    } else {
      pending.add("discardStaging");
      if (move.backups.some((b) => b.copied || b.sha256)) pending.add("removeCopies");
    }
  }

  let error = move.error ?? "The move failed";
  let notRestarted = false;
  let notRestartedCode: string | undefined;
  // Never two of it running: it starts on the source only once it is gone from the target.
  if (move.stoppedByMove) {
    if (pending.has("removeTargetContainer")) {
      pending.add("restartOnSource");
    } else {
      const restarted = await restartOnSource(move);
      if (restarted.owed) pending.add("restartOnSource");
      if (restarted.error) {
        notRestarted = true;
        notRestartedCode = restarted.code;
        error += ` (it could not be started again: ${restarted.error})`;
      }
    }
  } else if (!(await hostRevoked(move.from)) && (await putBackNowOrOwe(move))) {
    // Not started again, but its folder back in any case: owed until it is,
    // with the server held meanwhile (HOLDS_MARK).
    pending.add("restoreAsideOnSource");
  }

  // A container of it the target may still run keeps its ports there until it is removed (the mark stays meanwhile).
  await settleKeys(move.serverId, move._id, pending.has("removeTargetContainer") ? [move.to] : []);
  await save(move, {
    state: "failed",
    // On its source again, to stay there (#69: what the target got meanwhile is from before it).
    backOnSourceAt: new Date(),
    error,
    notRestarted,
    ...(notRestartedCode ? { notRestartedCode } : {}),
    asideOnTarget,
    ...(leftBytes !== undefined ? { leftBytes } : {}),
    pending: [...pending],
    finishedAt: new Date(),
  });
  if (!HOLDS_MARK.some((p) => pending.has(p))) await clearMark(move);
  syncLater(move.from);
  syncLater(move.to);
  await audit(move, "failed", move.startedBy.toString(), error);
  if (pending.size) scheduleSettle();
}

// ---------------------------------------------------------------------------
// Back to the state before the move
// ---------------------------------------------------------------------------

/**
 * "Back to the state before the move" (design 6.7, until confirmed): the
 * server goes back to its source folder; what it has on the target is set
 * aside there and waits for a confirmation. Who may: as for a confirmation
 * (mayDecide). `port`: another game port on the source than the one it had,
 * when that one is taken there now (not for one that goes back by name).
 */
export async function revertMove(serverId: string, userId: string, body: unknown): Promise<MoveView> {
  await connectDB();
  if (!body || typeof body !== "object" || (body as { understood?: unknown }).understood !== true) {
    throw badRequest("Going back loses everything since the move: say that you understood");
  }
  const asked = (body as { port?: unknown }).port;
  assertGamePort(asked);
  const move = await latestMove(serverId);
  if (!move || move.state !== "moved") throw new HttpError(409, "There is no move to go back from", MOVE_PENDING);
  if (!(await mayDecide(move, userId))) throw new HttpError(403, "Forbidden");
  if (move.pending.length || !move.asideOnSource) {
    throw new HttpError(409, "The move's cleanup on the source has not ended yet; try again later", MOVE_PENDING);
  }
  if (!reachable(move.from) || !reachable(move.to)) {
    throw new HttpError(503, "Both hosts must be reachable to go back", "HOST_UNREACHABLE");
  }
  if (await BackupModel.exists({ serverId: move.serverId, status: { $in: ["pending", "in_progress"] } })) {
    throw new HttpError(409, "A backup of the server is being made; try again when it has ended", "BACKUP_RUNNING");
  }
  const server = await ServerModel.findById(move.serverId).lean<IServer>();
  if (!server) throw notFound("Server not found");
  // It goes back to what the move says it had on the source (onSource): a
  // name it took on the target since never goes with it. A move from before
  // moves kept its port has nothing to say for one switched to a name since.
  const name = move.previousRoute?.name;
  if (!name && move.previousPort === undefined && server.route) throw routedServerMove();
  if (name && asked !== undefined) throw badRequest("A server that goes back by name gets no port of its own");
  // As for a move (planMove): one port is never published twice.
  if (asked !== undefined && asked === server.rconPort) throw badRequest("The game port cannot be the server's RCON port");
  const back = name ? undefined : (asked ?? move.previousPort ?? server.port);
  // Also a port the move remembers: the RCON port may have been set to it since.
  if (back !== undefined && back === server.rconPort) throw badRequest("The game port cannot be the server's RCON port");
  // A PROXY switch set on the target, or still on in the source's folder (which
  // a deploy on the target did not touch), is turned off by its first deploy on the source.
  const owed = [...proxyKindsOn(server), ...(move.previousProxySetUp ? [move.previousProxySetUp] : []), ...(move.previousProxyStillOn ?? [])];
  if (owed.length && !(await speaksRouting(move.from))) throw routingNeedsUpdate();
  const now = server.route?.name;
  await withServerNamesLock(move.from, async () => {
    // What it had there may have been given to another server since the move,
    // and the source may route no more.
    if (name) await assertHostRoutes(move.from);
    await assertPortsFree({
      ports: [back, server.rconPort].filter((p): p is number => typeof p === "number"),
      host: move.from,
      exceptServerId: serverId,
    });
    await assertMoveNamesFree(server, move.from, name);
    if (name) {
      await assertRouteRoom(move.from);
      await assertRouteQuota(move.from, move.projectKey, name);
    }
    // The move first: a confirmation at the same moment finds it taken (and
    // a revert finds a confirmation's claim), so no mark is ever left behind.
    // It keeps what the server has on the target, for an admin giving up.
    const claimed = await ServerMoveModel.updateOne(
      { _id: move._id, state: "moved", pending: [] },
      {
        $set: {
          state: "reverting",
          step: "revertStopping",
          driver: moves().driver,
          revertedBy: userId,
          targetPort: server.port,
          ...(now ? { targetRoute: { name: now } } : {}),
          ...(asked !== undefined ? { backPort: asked } : {}),
        },
        $unset: {
          error: 1,
          errorCode: 1,
          errorParams: 1,
          // A list from an earlier going back is stale for this one.
          portsLeftOut: 1,
          ...(now ? {} : { targetRoute: 1 }),
          ...(asked !== undefined ? {} : { backPort: 1 }),
        },
      },
    );
    if (claimed.modifiedCount === 0) throw new HttpError(409, "The move changed meanwhile; try again", MOVE_PENDING);
    const mark = { id: move._id, to: move.from, since: new Date(), ...(name ? { routeName: name } : { port: back }) };
    const unclaim = () =>
      ServerMoveModel.updateOne(
        { _id: move._id, state: "reverting", step: "revertStopping" },
        { $set: { state: "moved", step: "done" }, $unset: { revertedBy: 1, targetRoute: 1, targetPort: 1, backPort: 1 } },
      );
    let marked;
    try {
      marked = await ServerModel.updateOne(
        // Switched, renamed or given other ports meanwhile: the claim kept what it had.
        markableAsRead(server, move.to),
        // Its ports on the source again, reserved with the mark.
        { $set: { move: mark }, $addToSet: { portKeys: { $each: markKeys(server, mark) } } },
      );
    } catch (err) {
      await unclaim();
      if (isPortKeyTaken(err)) throw portTakenRefusal(err);
      throw err;
    }
    if (marked.modifiedCount === 0) {
      await unclaim();
      throw new HttpError(
        409,
        "The server cannot go back right now: it is starting, stopping or being restored, or how players reach it changed",
        "SERVER_BUSY",
      );
    }
  });
  syncLater(move.to);
  void drive(move._id.toString());
  return (await viewOf(move._id, userId))!;
}

export async function revertStep(move: IServerMove): Promise<void> {
  const id = move._id.toString();
  const actor = (move.revertedBy ?? move.startedBy).toString();
  switch (move.step) {
    case "revertStopping": {
      const server = await ServerModel.findById(move.serverId).select("status").lean();
      if (move.ranAtRevert === undefined) {
        await save(move, { ranAtRevert: server?.status === "running" || server?.status === "starting" });
      }
      await stopForMove(move.serverId.toString(), id, actor);
      await save(move, { step: "revertSwitching" });
      return;
    }
    case "revertSwitching": {
      // What the move says it had on the source; the target's route stays there.
      const current = await ServerModel.findById(move.serverId).select("route proxySetUp proxyStillOn port rconPort").lean<IServer>();
      const back = onSource(move, current);
      const switched = await serverToHost(
        markedOn(move, move.to),
        move.from,
        move,
        { set: back.set, unset: { ...back.unset, nodeReports: 1 } },
        { list: portsAfter(current, back), taken: "without" },
      );
      await switchBackups(move, "back");
      await syncHosts(move);
      // Without a port another server reserved there meanwhile: not started on it (revertStarting).
      await save(
        move,
        { step: "revertRestoring", ...(switched.leftOut.length ? { portsLeftOut: switched.leftOut } : {}) },
        switched.leftOut.length ? {} : { $unset: { portsLeftOut: 1 } },
      );
      return;
    }
    case "revertRestoring":
      await hostOf(move.from).transfer.restoreAside(id, move.sourceFolder!);
      await save(move, { step: "revertSettingAside", asideOnSource: false });
      return;
    case "revertSettingAside": {
      const target = hostOf(move.to);
      try {
        await target.transfer.setAside(id, targetFolder(move));
      } catch (err) {
        // The server's own folder, which lost the move's mark: an admin may
        // have it marked again and set aside (markMoveAgain).
        if (isHostError(err) && err.code === "REFUSED" && saysMarkLost(err.message)) {
          throw moveFailure(err.message, MOVE_MARK_MISSING, { host: await hostName(move.to) });
        }
        throw err;
      }
      const folder = (await target.transfer.asideSize(id).catch(() => null)) ?? 0;
      const archives = move.backups.filter((b) => b.copied).reduce((sum, b) => sum + (b.size ?? 0), 0);
      await save(move, { step: "revertStarting", asideOnTarget: true, leftBytes: folder + archives });
      return;
    }
    case "revertStarting": {
      let error: string | undefined;
      // Asked now: the note from the switch may be lost or stale.
      const taken = move.ranAtRevert ? await portsHeldByOthers(move.serverId) : [];
      const portTaken = taken.length > 0;
      if (portTaken) {
        error = `Back on the source, but not started there: a port of it is another server's there now (${taken.join(", ")})`;
      } else if (move.ranAtRevert) {
        try {
          await startForMove(move.serverId.toString(), id, actor);
        } catch (err) {
          if (unreachable(err)) throw err;
          error = `Back on the source, but it could not be started there: ${messageOf(err)}`;
        }
      }
      await settleKeys(move.serverId, move._id);
      await save(
        move,
        {
          state: "reverted",
          step: "done",
          finishedAt: new Date(),
          backOnSourceAt: new Date(),
          ...(error ? { error, errorCode: "REVERT_NOT_STARTED", errorParams: null } : {}),
          ...(portTaken ? { notRestarted: true, notRestartedCode: PORT_TAKEN } : {}),
        },
        error ? {} : { $unset: { error: 1, errorCode: 1, errorParams: 1 } },
      );
      await clearMark(move);
      syncLater(move.from);
      await audit(move, "reverted", actor, error, "back");
      return;
    }
    default:
      throw moveFailure(`A revert cannot go on from step ${move.step}`);
  }
}

// ---------------------------------------------------------------------------
// A going back whose folder on the target lost the move's mark
// ---------------------------------------------------------------------------

export const NOTHING_TO_MARK = "NOTHING_TO_MARK";

/**
 * An admin's way on (nodes.manage) for a going back that stopped because the
 * server's folder on the target lost the move's mark (MOVE_MARK_MISSING):
 * the folder is marked for the move again, and going back goes on, which
 * sets it aside there for the confirmation.
 */
export async function markMoveAgain(serverId: string, userId: string): Promise<MoveView> {
  await connectDB();
  if (!(await checkPermission(userId, "nodes.manage"))) throw new HttpError(403, "Forbidden");
  const move = await latestMove(serverId);
  if (!move || !waitsForMark(move)) {
    throw new HttpError(409, "There is no going back that waits for the folder's mark", NOTHING_TO_MARK);
  }
  // An admin gives it up: going on would undo that (and the give-up would end it nonetheless).
  if (beingGivenUp(move) || givingUp().has(move._id.toString())) {
    throw new HttpError(409, "The move is being given up", NOTHING_TO_MARK);
  }
  assertReachable(move.to);
  // Driven on by this process: a loop of another that wakes up meanwhile writes nothing (save).
  const driver = moves().driver;
  const taken = await ServerMoveModel.findOneAndUpdate(
    {
      _id: move._id,
      state: "reverting",
      step: "revertSettingAside",
      errorCode: MOVE_MARK_MISSING,
      driver: { $not: /^given-up-/ },
    },
    { $set: { driver } },
    { returnDocument: "after" },
  );
  if (!taken) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_MARK);
  const id = taken._id.toString();
  await hostOf(taken.to).transfer.markServer(id, refOf(taken));
  // Going back goes on: the reason it stopped for is gone.
  await ServerMoveModel.updateOne({ _id: taken._id, driver, step: "revertSettingAside" }, { $unset: NO_REASON });
  const host = await hostName(taken.to);
  console.log(`[move] ${id}: the server's folder on ${host} was marked again by ${userId}`);
  // The admin vouched that the folder is the server's own: written down.
  await logAction(taken.projectKey, "SERVER_MOVE_MARKED_AGAIN", userId, {
    serverId: taken.serverId.toString(),
    name: taken.serverName,
    host,
    hostId: taken.to,
    moveId: id,
  }).catch((err) => console.error("[move] Could not write the audit log:", err));
  // After a try that runs now, if any: the next one finds the mark.
  void (moves().driving.get(id) ?? Promise.resolve()).then(() => drive(id));
  return (await viewOf(taken._id, userId))!;
}
