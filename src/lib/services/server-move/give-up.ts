import "server-only";

import { randomUUID } from "node:crypto";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove, type MoveCleanup } from "@/lib/db/models/server-move";
import { logAction } from "@/lib/services/project.service";
import { HttpError } from "@/lib/api/errors";
import { settleKeys } from "@/lib/services/port-reservations";
import { checkPermission } from "@/lib/services/permission-check";
import type { MoveView } from "@/lib/moves/types";
import { failOrders } from "@/lib/nodes/outbox";
import { isConnected } from "@/lib/nodes/presence";
import { cleanupTurn, givingUp, moves, moveTiming, sleep } from "./state";
import { messageOf, NO_REASON } from "./failures";
import { archiveReferenced, hostName, hostOf, reachable, targetFolder, serverToHost, syncLater, switchBackups } from "./hosts";
import { againOnTarget, portsAfter, syncHosts } from "./routing";
import {
  holdMoveNames,
  clearMark,
  audit,
  awaitsConfirmation,
  latestMove,
  leftOn,
  markedOn,
  waitedFor,
  waitGivable,
} from "./record";
import { leftArchives, leftOnTarget } from "./cleanup";
import { viewOf } from "./view";

/** Giving up a confirmation or a going back that keeps failing. */

export const NOTHING_TO_GIVE_UP = "NOTHING_TO_GIVE_UP";

/**
 * The driver of a move an admin gives up (giveUpMove): it is never taken over
 * (settleMoves), so nothing drives it on between the give-up's decision and
 * the move's end. One cut by a panel restart stays as it stood, and is given
 * up again.
 */
const GIVING_UP = "given-up-";

export function beingGivenUp(move: Pick<IServerMove, "driver">): boolean {
  return !!move.driver?.startsWith(GIVING_UP);
}

/**
 * An admin's way out (nodes.manage) for a confirmation or a going back that
 * keeps failing: the move stops being tried, and stops counting as under
 * way. A confirmation ends as confirmed with what is left listed for the
 * admin to remove by hand; a going back ends where it stood: before the
 * switch back the server stays on the target (as moved), after it on the
 * source (as reverted). Nothing is removed.
 *
 * A try this process runs meanwhile (the settling's) ends first, which may
 * take as long as its orders (minutes to hours): one that has not ended
 * within moveTiming.giveUpWaitMs is waited for after the answer, the move
 * shown as being given up meanwhile (MoveView.givingUp).
 */
export async function giveUpMove(serverId: string, userId: string): Promise<MoveView> {
  await connectDB();
  if (!(await checkPermission(userId, "nodes.manage"))) throw new HttpError(403, "Forbidden");
  const move = await latestMove(serverId);
  const giving = givingUp();
  // Asked again while a give-up of this process runs (another tab, another
  // admin): that one ends it, also when the move has ended meanwhile (it
  // holds it until it has let go). Held from here, before the first wait, so
  // two never both take the move.
  if (move && giving.has(move._id.toString())) return (await viewOf(move._id, userId))!;
  if (!move || (move.state !== "reverting" && move.state !== "confirming") || !move.error) {
    throw new HttpError(409, "There is no confirmation or going back that keeps failing", NOTHING_TO_GIVE_UP);
  }
  const id = move._id.toString();
  const token = `${GIVING_UP}${randomUUID()}`;
  giving.set(id, token);
  const letGo = () => {
    if (giving.get(id) === token) giving.delete(id);
  };
  let background = false;
  try {
    // Taken from whoever drives it: a loop that wakes up meanwhile writes nothing
    // (save), and the settling never takes it over (GIVING_UP).
    const taken = await ServerMoveModel.findOneAndUpdate(
      { _id: move._id, state: move.state, step: move.step, error: { $exists: true } },
      { $set: { driver: token } },
      { new: true },
    );
    if (!taken) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_GIVE_UP);
    const running = moves().driving.get(id);
    const ended =
      !running ||
      (await Promise.race([
        running.then(
          () => true,
          () => true,
        ),
        sleep(moveTiming.giveUpWaitMs).then(() => false),
      ]));
    if (ended) {
      await endGivenUp(taken._id, token, userId);
      // Over before the answer: the page reads it as given up, not as being given up.
      letGo();
      return (await viewOf(taken._id, userId))!;
    }
    // What the try does on a host is undone once it has ended, not while it runs;
    // it writes nothing to the move (save). A give-up that fails then says so on the move.
    background = true;
    void running!
      .catch(() => {})
      .then(() => endGivenUp(taken._id, token, userId))
      .catch((err: unknown) => givenUpFailed(taken._id, token, err))
      .finally(letGo);
    return (await viewOf(taken._id, userId))!;
  } finally {
    if (!background) letGo();
  }
}

export const GIVE_UP_FAILED = "GIVE_UP_FAILED";

/**
 * A give-up that ended the move after the answer, and failed: said on the
 * move as its reason (the page shows it, and offers the give-up again), as
 * long as the give-up still holds it.
 */
async function givenUpFailed(moveId: IServerMove["_id"], token: string, err: unknown): Promise<void> {
  const why = messageOf(err);
  console.warn(`[move] ${moveId}: giving the move up failed:`, why);
  await ServerMoveModel.updateOne(
    { _id: moveId, driver: token },
    { $set: { error: `Giving the move up failed: ${why}`, errorCode: GIVE_UP_FAILED, errorParams: null } },
  ).catch((write) => console.error(`[move] ${moveId}: the give-up's failure could not be written:`, messageOf(write)));
}

/**
 * Ends a move this give-up took over (`token`), as it is now: read again, as
 * a try that ran meanwhile may have done more on a host than the move says.
 */
async function endGivenUp(moveId: IServerMove["_id"], token: string, userId: string): Promise<void> {
  const taken = await ServerMoveModel.findOne({ _id: moveId, driver: token });
  if (!taken) {
    // Ended by another give-up meanwhile (another process): that is what was asked.
    const now = await ServerMoveModel.findById(moveId).select("state givenUpBy").lean<IServerMove>();
    if (now?.givenUpBy && now.state !== "reverting" && now.state !== "confirming") return;
    throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_GIVE_UP);
  }
  const id = taken._id.toString();
  const end = { givenUpBy: userId, finishedAt: new Date(), driver: moves().driver };
  /** Writes the move's end while this give-up holds it (another give-up that took it over ends it). */
  const endAs = async (set: Record<string, unknown>, unset?: Record<string, 1>) => {
    await settleKeys(taken.serverId, taken._id);
    const ended = await ServerMoveModel.updateOne(
      { _id: taken._id, driver: token },
      { $set: { ...end, ...set }, ...(unset ? { $unset: unset } : {}) },
    );
    if (ended.matchedCount === 0) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_GIVE_UP);
  };
  let backOnTarget = false;
  let backOnSource = false;
  if (taken.state === "confirming") {
    const hostId = leftOn(taken);
    let folder: string | null = `.aethera-left-${id}`;
    if (reachable(hostId)) {
      const size = await hostOf(hostId).transfer.asideSize(id).catch(() => undefined);
      if (size === null) folder = null;
    }
    const archives = (await leftArchives(taken, hostId)).map((a) => a.path);
    await endAs({ state: "confirmed", step: "done", givenUp: { host: hostId, folder, archives } }, NO_REASON);
  } else if (["revertStopping", "revertSwitching", "revertRestoring"].includes(taken.step)) {
    // Not back on the source yet: it stays on the target, as after the move.
    if (taken.step === "revertRestoring" && taken.sourceFolder && reachable(taken.from)) {
      await hostOf(taken.from)
        .transfer.setAside(id, taken.sourceFolder)
        .catch((err) => console.warn(`[move] ${id}: the source's folder could not be set aside again:`, messageOf(err)));
    }
    // With what it had there when going back began (the target kept its name).
    const current = await ServerModel.findById(taken.serverId).select("route port rconPort").lean<IServer>();
    const there = againOnTarget(taken, current);
    await serverToHost(
      markedOn(taken, taken.from),
      taken.to,
      taken,
      { set: there.set, unset: { ...there.unset, nodeReports: 1 } },
      { list: portsAfter(current, there), taken: "without" },
    );
    // Back on the target: the name it was to have on the source is held for its project.
    await holdMoveNames(taken);
    await switchBackups(taken, "forward");
    // The move stands: why going back failed is no reason shown for it (the
    // audit keeps it). Ended before the routes are sent, which may be slow.
    await endAs({ state: "moved", step: "done" }, NO_REASON);
    backOnTarget = true;
  } else {
    // On its source again: it stays there; what the target has is left where it is.
    let aside = taken.asideOnTarget;
    let leftBytes = taken.leftBytes;
    // A try that ran meanwhile may have set the target's folder aside without
    // saying so (it writes nothing to the move then): asked there.
    if (!aside && reachable(taken.to)) {
      const size = await hostOf(taken.to).transfer.asideSize(id).catch(() => null);
      if (typeof size === "number") {
        aside = true;
        leftBytes = await leftOnTarget(taken);
      }
    }
    // The name it had on the target is held for its project.
    await holdMoveNames(taken);
    await endAs({
      state: "reverted",
      step: "done",
      backOnSourceAt: new Date(),
      asideOnTarget: true,
      ...(leftBytes !== undefined ? { leftBytes } : {}),
      error: "An admin gave the move up before going back ended",
      errorCode: "MOVE_GIVEN_UP",
      errorParams: null,
      ...(aside ? {} : { givenUp: { host: taken.to, folder: targetFolder(taken), archives: [] } }),
    });
    backOnSource = true;
  }
  await clearMark(taken);
  // After the end: a failure is logged, and the minute's rebuild of the routes sends them again.
  if (backOnTarget) await syncHosts(taken);
  syncLater(taken.from);
  syncLater(taken.to);
  // Ended as it was before going back, or back on the source: only the latter changed its address.
  await audit(taken, "givenUp", userId, taken.error, backOnSource ? "back" : undefined);
}

// ---------------------------------------------------------------------------
// Giving up a wait for a host
// ---------------------------------------------------------------------------

/** What a cleanup would have done, left on its host: a folder there, or archives. */
async function leftBy(
  move: IServerMove,
  cleanup: MoveCleanup,
): Promise<{ host: string; folder: string | null; archives: string[] }> {
  const id = move._id.toString();
  switch (cleanup) {
    case "discardStaging":
      // What the target received for the move, in the move's own folder there.
      return { host: move.to, folder: `.aethera-move-${id}`, archives: [] };
    case "setAsideOnTarget":
      // A going back that failed waits for no confirmation, which would remove
      // the copies of its backups there with the folder: they are left too.
      return {
        host: move.to,
        folder: targetFolder(move),
        archives: awaitsConfirmation(move) ? [] : await copiesOnTarget(move),
      };
    case "setAside":
      return { host: move.from, folder: move.sourceFolder ?? targetFolder(move), archives: [] };
    default:
      return { host: move.to, folder: null, archives: await copiesOnTarget(move) };
  }
}

/** The copies of a move's backups on its target that no record refers to. */
async function copiesOnTarget(move: IServerMove): Promise<string[]> {
  const archives: string[] = [];
  for (const backup of move.backups) {
    if (!backup.copied && !backup.sha256) continue;
    if (await archiveReferenced(backup.toHost, backup.toPath)) continue;
    archives.push(backup.toPath);
  }
  return archives;
}

/**
 * An admin's way out (nodes.manage) for a cleanup that waits for a host
 * that cannot be reached (#69): the cleanups that may be given up
 * (waitGivable) are no longer owed, and what each would have done is left
 * where it is and listed on the move for an admin to look at there. Nothing
 * is removed, and the move's state stays as it is.
 *
 * A try of them may have begun while the host was still there: its order
 * would wait for the host, and be carried out once it is back. So the orders
 * a host that is gone has not taken fail first, which ends such a try, and
 * the cleanups are given up in a turn of their own (cleanupTurn).
 */
export async function giveUpWait(serverId: string, userId: string): Promise<MoveView> {
  await connectDB();
  if (!(await checkPermission(userId, "nodes.manage"))) throw new HttpError(403, "Forbidden");
  const asked = await latestMove(serverId);
  if (!asked) throw nothingWaits();
  for (const cleanup of waitGivable(asked)) {
    const host = waitedFor(asked, cleanup)!;
    if (!isConnected(host)) failOrders(host, "The node cannot be reached");
  }
  const end = await cleanupTurn(asked._id.toString(), moveTiming.giveUpWaitMs);
  if (!end) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_GIVE_UP);
  try {
    return await giveUpWaiting(serverId, userId);
  } finally {
    end();
  }
}

const nothingWaits = () =>
  new HttpError(409, "No cleanup of the move waits for a host that cannot be reached", NOTHING_TO_GIVE_UP);

async function giveUpWaiting(serverId: string, userId: string): Promise<MoveView> {
  const move = await latestMove(serverId);
  const given = move ? waitGivable(move) : [];
  if (!move || !given.length) throw nothingWaits();
  const at = new Date();
  const entries = [];
  for (const cleanup of given) entries.push({ cleanup, ...(await leftBy(move, cleanup)), at, by: userId });
  // Only what this answer saw: a cleanup done meanwhile (its host came back) is
  // not listed as left. The move's state stays: a confirmation still owed
  // removes what it would have (the copies of its backups), never what is listed.
  const written = await ServerMoveModel.updateOne(
    { _id: move._id, state: move.state, pending: { $all: given } },
    { $pull: { pending: { $in: given } }, $push: { waitGivenUp: { $each: entries } } },
  );
  if (written.modifiedCount === 0) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_GIVE_UP);
  console.warn(`[move] ${move._id}: ${userId} gave up waiting for ${given.join(", ")}; what they would have done is left`);
  for (const entry of entries) {
    await logAction(move.projectKey, "SERVER_MOVE_WAIT_GIVEN_UP", userId, {
      serverId: move.serverId.toString(),
      name: move.serverName,
      moveId: move._id.toString(),
      cleanup: entry.cleanup,
      host: await hostName(entry.host),
      hostId: entry.host,
      ...(entry.folder ? { folder: entry.folder } : {}),
      archives: entry.archives,
    }).catch((err) => console.error("[move] Could not write the audit log:", err));
  }
  return (await viewOf(move._id, userId))!;
}
