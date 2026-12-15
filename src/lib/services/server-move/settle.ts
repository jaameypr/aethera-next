import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove, type MoveCleanup } from "@/lib/db/models/server-move";
import { onNodeConnected } from "@/lib/nodes/presence";
import { settleKeys, unmark } from "@/lib/services/port-reservations";
import { cleanupTurn, moveTiming, ACTIVE, PRE_SWITCH, HOLDS_MARK, moves } from "./state";
import { MoveError, moveFailure, messageOf, MOVE_FAILED } from "./failures";
import { hostOf, reachable, hostRevoked, refOf } from "./hosts";
import { clearMark, AWAITING, leftOn } from "./record";
import { drive, switched, failBeforeSwitch } from "./drive";
import {
  removeCopies,
  putBackAside,
  restartOnSource,
  removeServerContainers,
  leftOnTarget,
  setAsideOnTarget,
} from "./cleanup";
import { unmarkLive } from "./confirmation";
import { beingGivenUp } from "./give-up";
import { settleInterruptedMoveBack } from "./target-backups";

/** After a restart, and when a host is back: every move is brought to a known state. */

/** Does what a move still owes, in its turn and as the move is then: an admin may have given some of it up meanwhile. */
async function settlePending(moveId: IServerMove["_id"]): Promise<void> {
  const end = await cleanupTurn(moveId.toString());
  try {
    const move = await ServerMoveModel.findOne({ _id: moveId, pending: { $ne: [] }, state: { $nin: ACTIVE } });
    if (move) await runPending(move);
  } finally {
    end?.();
  }
}

async function runPending(move: IServerMove): Promise<void> {
  const pending = new Set<MoveCleanup>(move.pending);
  const ref = refOf(move);
  const id = move._id.toString();
  const tryOn = async (cleanup: MoveCleanup, hostId: string, work: () => Promise<unknown>) => {
    if (!pending.has(cleanup) || !reachable(hostId)) return;
    try {
      await work();
      pending.delete(cleanup);
    } catch (err) {
      console.warn(`[move] ${id}: ${cleanup} on ${hostId} failed:`, messageOf(err));
    }
  };
  // A node that was revoked holds nothing of the panel's any more, and
  // starts nothing: what is owed to it is dropped.
  if (await hostRevoked(move.to)) {
    for (const cleanup of ["discardStaging", "setAsideOnTarget", "removeCopies", "removeTargetContainer"] as const) {
      pending.delete(cleanup);
    }
  }
  if (await hostRevoked(move.from)) {
    for (const cleanup of ["setAside", "restartOnSource", "restoreAsideOnSource"] as const) pending.delete(cleanup);
  }
  await tryOn("removeTargetContainer", move.to, () =>
    removeServerContainers(hostOf(move.to), ref, move.targetContainerId),
  );
  await tryOn("discardStaging", move.to, () => hostOf(move.to).transfer.discardReceived(id));
  let asideOnTarget = move.asideOnTarget;
  let leftBytes = move.leftBytes;
  await tryOn("setAsideOnTarget", move.to, async () => {
    await setAsideOnTarget(move);
    asideOnTarget = true;
    leftBytes = await leftOnTarget(move);
  });
  await tryOn("removeCopies", move.to, () => removeCopies(move));
  let notRestarted = move.notRestarted ?? false;
  let notRestartedCode = move.notRestartedCode;
  if (pending.has("restartOnSource") && !pending.has("removeTargetContainer") && reachable(move.from)) {
    const restarted = await restartOnSource(move);
    if (!restarted.owed) pending.delete("restartOnSource");
    if (restarted.error) {
      notRestarted = true;
      notRestartedCode = restarted.code;
      console.warn(`[move] ${id}: the server could not be started again: ${restarted.error}`);
    }
  }
  let aside = move.asideOnSource;
  await tryOn("restoreAsideOnSource", move.from, async () => {
    try {
      await putBackAside(move);
    } catch (err) {
      // Nothing of it there to put back: nothing is owed any more.
      if (!(err instanceof MoveError)) throw err;
    }
    aside = false;
  });
  await tryOn("setAside", move.from, async () => {
    await hostOf(move.from).transfer.setAside(id, move.sourceFolder!);
    aside = true;
  });

  // The ports of the host it left go once no container of it may run there (see finishReturn).
  await settleKeys(move.serverId, move._id, pending.has("removeTargetContainer") ? [move.to] : []);

  // Only what was done goes: what is still owed stays written.
  const done = move.pending.filter((p) => !pending.has(p));
  await ServerMoveModel.updateOne(
    { _id: move._id },
    {
      ...(done.length ? { $pull: { pending: { $in: done } } } : {}),
      $set: {
        asideOnSource: aside,
        asideOnTarget,
        notRestarted,
        ...(notRestartedCode ? { notRestartedCode } : {}),
        ...(leftBytes !== undefined ? { leftBytes } : {}),
      },
    },
  );
  if (!HOLDS_MARK.some((p) => pending.has(p))) await clearMark(move);
}

/**
 * Brings every move to a known state: one a restarted panel finds under way
 * fails (before the switch) or is carried on (after it); cleanups that wait
 * for a host are done once it can be reached. Says whether anything still
 * waits.
 */
export function settleMoves(): Promise<boolean> {
  const s = moves();
  // Asked for while a pass runs (a node that connected, the timer): one more
  // pass once it has ended, shared by all who asked meanwhile. The running one
  // may have passed what was asked for already (a host it found away), and
  // would leave it to the next round of the timer.
  if (s.settling) {
    const next = () => {
      s.settleNext = null;
      return settleMoves();
    };
    return (s.settleNext ??= s.settling.then(next, next));
  }
  s.settling = settleAll().finally(() => {
    s.settling = null;
  });
  return s.settling;
}

async function settleAll(): Promise<boolean> {
  await connectDB();
  const s = moves();
  const work: Promise<unknown>[] = [];

  const active = await ServerMoveModel.find({ state: { $in: ACTIVE } });
  for (const move of active) {
    const id = move._id.toString();
    if (move.driver === s.driver && s.driving.has(id)) continue;
    // An admin gives it up: driven on, it would undo what the give-up decided.
    if (beingGivenUp(move)) continue;
    const taken = await ServerMoveModel.updateOne(
      { _id: move._id, driver: move.driver ?? null, state: move.state },
      { $set: { driver: s.driver } },
    );
    // Matched, not modified: one this process drove and stopped driving
    // (waiting for a host, a failed confirmation) is driven again too.
    if (taken.matchedCount === 0) continue;
    const mine = (await ServerMoveModel.findById(move._id))!;
    const interrupted = move.driver !== s.driver;
    // Before the switch a move fails that a restart cut, and one of this
    // process whose failure began (its reason is written first) and was not
    // written to its end. That one is never driven on: the failure may have
    // started the server on its source again, and a copy of a running server
    // would follow. One of this process without a reason is only between its
    // record and its first drive (beginMove), or retries a step: driven.
    if (
      (interrupted || !!mine.error) &&
      mine.state === "moving" &&
      (PRE_SWITCH.includes(mine.step) || (mine.step === "switching" && !(await switched(mine))))
    ) {
      const reason = interrupted
        ? moveFailure("The panel restarted during the move", "PANEL_RESTARTED")
        : new MoveError(409, mine.error!, mine.errorCode ?? MOVE_FAILED, mine.errorParams ?? undefined);
      work.push(
        failBeforeSwitch(mine, reason).catch((err) =>
          console.error(`[move] ${id}: ending an interrupted move failed:`, err),
        ),
      );
    } else {
      work.push(drive(id));
    }
  }
  await Promise.all(work);

  for (const move of await ServerMoveModel.find({ pending: { $ne: [] }, state: { $nin: ACTIVE } }).select("_id").lean()) {
    await settlePending(move._id).catch((err) => console.error(`[move] ${move._id}: a cleanup failed:`, err));
  }

  // A copy left on a node that was revoked since: nothing is left to remove,
  // nor to go back to.
  for (const move of await ServerMoveModel.find({ ...AWAITING, pending: [] })) {
    if (!(await hostRevoked(leftOn(move)))) continue;
    const confirmed = await ServerMoveModel.updateOne(
      { _id: move._id, state: move.state, pending: [] },
      { $set: { state: "confirmed", step: "done", confirmedAt: new Date() } },
    );
    if (confirmed.modifiedCount) {
      console.log(`[move] ${move._id}: its copy was on a revoked node; nothing is left to remove`);
      await unmarkLive(move);
    }
  }

  // Backups being moved back by a panel that stopped: what it may have left is listed.
  await settleInterruptedMoveBack(s.driver).catch((err) =>
    console.error("[move] Settling an interrupted moving back of backups failed:", err),
  );

  // A mark whose move is over (a panel that stopped between the two writes).
  const marked = await ServerModel.find({ move: { $ne: null } }).select("move").lean<IServer[]>();
  for (const server of marked) {
    const move = await ServerMoveModel.findById(server.move!.id).select("state pending").lean<IServerMove>();
    const over = !move || !(ACTIVE as readonly string[]).includes(move.state);
    if (over && !HOLDS_MARK.some((p) => move?.pending.includes(p))) {
      await unmark(server._id, server.move!.id);
    }
  }

  return (
    (await ServerMoveModel.exists({ pending: { $ne: [] } })) !== null ||
    (await ServerMoveModel.exists({ state: { $in: ["reverting", "confirming"] }, error: { $exists: true } })) !== null ||
    (await ServerMoveModel.find({ state: "moving" }).select("_id").lean()).some(
      (m) => !s.driving.has(m._id.toString()),
    )
  );
}

export function scheduleSettle(): void {
  const s = moves();
  if (s.timer) return;
  s.timer = setTimeout(() => {
    s.timer = null;
    void settleMoves()
      .then((open) => {
        if (open) scheduleSettle();
      })
      .catch((err) => console.error("[move] Settling moves failed:", err));
  }, moveTiming.retryMs);
  s.timer.unref?.();
}

/** At the panel's start: moves are settled now, whenever a node connects, and while anything waits. */
export function watchMoves(): void {
  const s = moves();
  if (!s.watching) {
    s.watching = true;
    onNodeConnected(
      () =>
        settleMoves()
          .then((open) => {
            if (open) scheduleSettle();
          })
          .catch((err) => console.error("[move] Settling moves failed:", err)),
      { roles: ["servers"] },
    );
  }
  void settleMoves()
    .then((open) => {
      if (open) scheduleSettle();
    })
    .catch((err) => console.error("[move] Settling moves failed:", err));
}
