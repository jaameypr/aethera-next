import "server-only";

import { ServerModel } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove, type MoveCleanup } from "@/lib/db/models/server-move";
import { settleKeys } from "@/lib/services/port-reservations";
import { ACTIVE, PRE_SWITCH, HOLDS_MARK, copiedBytes, moves } from "./state";
import { Abandoned, moveFailure, failureOf, unreachable, messageOf, failureFields } from "./failures";
import { hostOf, reachable, hostIdOf, hostRevoked, syncLater } from "./hosts";
import { save, clearMark, audit } from "./record";
import {
  stepQueue,
  stepStop,
  stepList,
  stepCopy,
  stepVerify,
  stepBackups,
  stepSwitch,
  stepPlace,
  stepStart,
  stepStarted,
  stepSetAside,
} from "./steps";
import { removeCopies, restartOnSource } from "./cleanup";
import { returnToSource, finishReturn, revertStep } from "./going-back";
import { removeLeftCopy } from "./confirmation";
import { scheduleSettle } from "./settle";

/** Driving a move: its steps one after another in this process, and what a failure ends in. */

/** Runs a move's steps in this process until it ends, waits, or another process takes it. */
export function driveMove(moveId: string): Promise<void> {
  return drive(moveId);
}

export function drive(moveId: string): Promise<void> {
  const s = moves();
  const running = s.driving.get(moveId);
  // Asked for while a drive runs (a confirmation, a going back): one more
  // pass once it has stopped. The running one may be past its last look at
  // the move (ending it, it reads it no more) and would leave what was asked
  // for the minute's settling.
  if (running) return running.then(() => drive(moveId));
  // Who drives: a process that took the move over (a restart) has another id.
  const me = s.driver;
  const work = (async () => {
    for (;;) {
      const move = await ServerMoveModel.findById(moveId);
      if (!move || move.driver !== me || s.driver !== me) return;
      if (!(ACTIVE as readonly string[]).includes(move.state)) return;
      try {
        await stepOnce(move);
        // A host it waited for was there again.
        if (move.waitingFor) await ServerMoveModel.updateOne({ _id: move._id, driver: me }, { $unset: { waitingFor: 1 } });
        // A step of going back that failed before worked now: its reason is gone.
        if (move.error && move.state === "reverting") {
          await ServerMoveModel.updateOne(
            { _id: move._id, driver: me, state: "reverting" },
            { $unset: { error: 1, errorCode: 1, errorParams: 1 } },
          );
        }
      } catch (err) {
        if (err instanceof Abandoned) return;
        const stop = await onFailure(moveId, err, me).catch((failure) => {
          if (failure instanceof Abandoned) return true;
          console.error(`[move] ${moveId}: handling a failure failed:`, failure);
          // Ended by the settling (settleMoves): one before the switch fails
          // there, never goes on (a stop it began may have been undone).
          scheduleSettle();
          return true;
        });
        if (stop) return;
      }
    }
  })().finally(() => {
    if (s.driving.get(moveId) !== work) return;
    s.driving.delete(moveId);
    // Its copy's count is the page's only while it is driven here.
    copiedBytes().delete(moveId);
  });
  s.driving.set(moveId, work);
  return work;
}

async function stepOnce(move: IServerMove): Promise<void> {
  if (move.state === "confirming") return removeLeftCopy(move);
  if (move.state === "reverting") return revertStep(move);
  switch (move.step) {
    case "queued":
      return stepQueue(move);
    case "marked":
    case "stopping":
      return stepStop(move);
    case "listing":
      return stepList(move);
    case "copying":
      return stepCopy(move);
    case "verifying":
      return stepVerify(move);
    case "backups":
      return stepBackups(move);
    case "switching":
      return stepSwitch(move);
    case "switched":
      return stepPlace(move);
    case "placed":
      return stepStart(move);
    case "starting":
      return stepStarted(move);
    case "settingAside":
      return stepSetAside(move);
    case "returning":
      return finishReturn(move);
    default:
      throw moveFailure(`A move cannot go on from step ${move.step}`);
  }
}

/** What a failure ends in; true when the move is not to be driven on now. */
async function onFailure(moveId: string, err: unknown, me: string): Promise<boolean> {
  const move = await ServerMoveModel.findById(moveId);
  // Taken over meanwhile: the new driver ends it.
  if (!move || move.driver !== me) return true;
  console.warn(`[move] ${moveId} (${move.serverName}, step ${move.step}):`, messageOf(err));
  if (move.state === "reverting" || move.state === "confirming") {
    // Half of a revert or a confirmation is no state to stop in: it is tried
    // again when the hosts can be reached (settleMoves), or given up by an admin.
    await save(move, failureFields(failureOf(err)));
    scheduleSettle();
    return true;
  }
  if (move.state !== "moving") return true;
  if (PRE_SWITCH.includes(move.step) || (move.step === "switching" && !(await switched(move)))) {
    await failBeforeSwitch(move, err);
    return true;
  }
  if (move.step === "returning") {
    await save(move, failureFields(failureOf(err)));
    scheduleSettle();
    return true;
  }
  // Past the switch the server's record is on the target. A target that was
  // revoked is no place to wait for: everything goes back to the source.
  if (await hostRevoked(move.to)) {
    await returnToSource(move, moveFailure("The target node was revoked; the move went back to the source", "TARGET_REVOKED"));
    return true;
  }
  if (move.step === "settingAside" || move.step === "done") {
    // The server runs on the target: the last step is tried again, never
    // undone (it sets the source's folder aside, which is idempotent).
    scheduleSettle();
    return true;
  }
  if (unreachable(err) || !reachable(move.to)) {
    // A target that is away is waited for: the move goes on when it is back.
    await save(move, { waitingFor: move.to });
    scheduleSettle();
    return true;
  }
  await returnToSource(move, err);
  return true;
}

export async function switched(move: IServerMove): Promise<boolean> {
  const server = await ServerModel.findById(move.serverId).select("host").lean();
  return !!server && hostIdOf(server) === move.to;
}

/**
 * A failure before the switch: the server is where it was, and runs again if
 * it ran. Its reason is written first: should the end not be written (the
 * database away), the settling ends the move with it, as it never drives a
 * move on that failed before the switch (settleMoves).
 */
export async function failBeforeSwitch(move: IServerMove, err: unknown): Promise<void> {
  const pending = new Set<MoveCleanup>(move.pending);
  const failure = failureOf(err);
  await save(move, failureFields(failure));
  let error = failure.error;
  let notRestarted = false;
  let notRestartedCode: string | undefined;
  if (reachable(move.to)) {
    await hostOf(move.to)
      .transfer.discardReceived(move._id.toString())
      .catch(() => pending.add("discardStaging"));
    await removeCopies(move).catch(() => pending.add("removeCopies"));
  } else if (!(await hostRevoked(move.to))) {
    pending.add("discardStaging");
    if (move.backups.some((b) => b.copied || b.sha256)) pending.add("removeCopies");
  }
  if (move.stoppedByMove) {
    const restarted = await restartOnSource(move);
    if (restarted.owed) pending.add("restartOnSource");
    if (restarted.error) {
      notRestarted = true;
      notRestartedCode = restarted.code;
      error += ` (it could not be started again: ${restarted.error})`;
    }
  }
  await settleKeys(move.serverId, move._id);
  await save(
    move,
    {
      state: "failed",
      ...failureFields(failure),
      error,
      notRestarted,
      ...(notRestartedCode ? { notRestartedCode } : {}),
      pending: [...pending],
      finishedAt: new Date(),
    },
    { $unset: { waitingFor: 1 } },
  );
  if (!HOLDS_MARK.some((p) => pending.has(p))) await clearMark(move);
  syncLater(move.from);
  await audit(move, "failed", move.startedBy.toString(), error);
  if (pending.size) scheduleSettle();
}
