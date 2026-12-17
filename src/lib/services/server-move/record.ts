import "server-only";

import mongoose from "mongoose";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove, type MoveCleanup } from "@/lib/db/models/server-move";
import { onHost } from "@/lib/hosts";
import { keyedAs, unmark } from "@/lib/services/port-reservations";
import { resolveProjectRole } from "@/lib/services/project-access";
import { checkPermission } from "@/lib/services/permission-check";
import { logAction } from "@/lib/services/project.service";
import { holdRouteName } from "@/lib/routing/server-routing.service";
import { ACTIVE, PRE_SWITCH, moves } from "./state";
import { Abandoned, messageOf, MOVE_MARK_MISSING } from "./failures";
import { hostName, reachable } from "./hosts";
import { addressChange } from "./routing";

/** The move's record: its writes, its end in the audit log, and what it says about the move. */

/** The states a move ends in after moving or going back. */
const ENDS = new Set(["moved", "failed", "reverted"]);

/**
 * Holds the names a move's server gave up for its project (issue #94), as
 * the move ends, its record already where it stays: its name on the source,
 * its name on the target once its record was switched there (a move), or the
 * name it had there (a going back). Written while the move still keeps them
 * (mayBringBack, its mark), so none is free for another project in between.
 * A name a server has there as it ends was not given up: the server's own
 * (a move that failed or went back, #94 B-M3) or, after a hold that ended,
 * another server's; it is not held.
 */
export async function holdMoveNames(move: IServerMove): Promise<void> {
  const names: [string, string][] = [];
  if (move.previousRoute?.name) names.push([move.from, move.previousRoute.name]);
  // A move that failed while switching never had its record there ("switching" ends a move only before the switch).
  if (move.state === "moving" && !PRE_SWITCH.includes(move.step) && move.step !== "switching" && move.route?.name) {
    names.push([move.to, move.route.name]);
  }
  if (move.state === "reverting" && move.targetRoute?.name) names.push([move.to, move.targetRoute.name]);
  for (const [host, name] of names) {
    if (await ServerModel.exists({ ...onHost(host), "route.name": name })) continue;
    await holdRouteName(host, name, move.projectKey);
  }
}

/** Writes to the move, as long as the driver it was read under still drives it. */
export async function save(move: IServerMove, set: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> {
  if (typeof set.state === "string" && ENDS.has(set.state) && (move.state === "moving" || move.state === "reverting")) {
    await holdMoveNames(move);
  }
  const result = await ServerMoveModel.updateOne(
    { _id: move._id, driver: move.driver ?? moves().driver },
    { $set: set, ...extra },
  );
  if (result.matchedCount === 0) throw new Abandoned();
}

/**
 * The server's mark goes, and with it, in the same write, the ports it held
 * on the host it is not on (see port-reservations: its keys only grow while
 * it is marked).
 */
export async function clearMark(move: IServerMove): Promise<void> {
  await unmark(move.serverId, move._id);
}

/**
 * Writes down a move's end. `went`: the server's address changed with it, to
 * the target (a move) or back to the source (a going back): what players
 * typed before and type after.
 */
export async function audit(
  move: IServerMove,
  result: "moved" | "failed" | "reverted" | "givenUp",
  actor: string,
  error?: string,
  went?: "there" | "back",
) {
  const [from, to] = await Promise.all([hostName(move.from), hostName(move.to)]);
  const address = went
    ? await addressChange(move, went).catch((err) => {
        console.warn(`[move] ${move._id}: its addresses could not be worked out for the audit log:`, messageOf(err));
        return null;
      })
    : null;
  await logAction(move.projectKey, "SERVER_MOVED", actor, {
    serverId: move.serverId.toString(),
    name: move.serverName,
    // A revert goes the other way.
    ...(result === "reverted" ? { from: to, to: from, fromId: move.to, toId: move.from } : { from, to, fromId: move.from, toId: move.to }),
    result,
    ...(address ? { addressBefore: address.before, addressAfter: address.after } : {}),
    ...(error ? { error } : {}),
    ...(move.runId ? { runId: move.runId.toString() } : {}),
  }).catch((err) => console.error("[move] Could not write the audit log:", err));
}

/**
 * The cleanups an admin may stop waiting for (giveUpWait), and the host each
 * waits for: each would only set a folder aside or remove a copy there, so
 * stopping leaves that where it is (listed) and loses nothing. Never one that
 * keeps the server marked (HOLDS_MARK): a container of it that may still run
 * on the target, or its own folder set aside on the source, is seen to first
 * (a start meanwhile could run it twice, or over an empty folder); nor its
 * start on the source again (an admin starts it by hand then).
 */
const WAITS_FOR: Partial<Record<MoveCleanup, "from" | "to">> = {
  discardStaging: "to",
  setAsideOnTarget: "to",
  removeCopies: "to",
  setAside: "from",
};

/** The host a cleanup that may be given up waits for (its id); none for one that is never given up. */
export function waitedFor(move: Pick<IServerMove, "from" | "to">, cleanup: MoveCleanup): string | undefined {
  const side = WAITS_FOR[cleanup];
  return side === undefined ? undefined : move[side];
}

/** The cleanups of a move that is over which wait for a host that cannot be reached, and may be given up. */
export function waitGivable(move: Pick<IServerMove, "state" | "pending" | "from" | "to">): MoveCleanup[] {
  if ((ACTIVE as readonly string[]).includes(move.state)) return [];
  return move.pending.filter((cleanup) => {
    const side = WAITS_FOR[cleanup];
    return side !== undefined && !reachable(move[side]);
  });
}

/** Moves whose copy left behind waits for a confirmation. */
export const AWAITING = {
  $or: [{ state: { $in: ["moved", "reverted"] as const } }, { state: "failed" as const, asideOnTarget: true }],
};

/** Whether a move's copy left behind waits for a confirmation. */
export function awaitsConfirmation(move: Pick<IServerMove, "state" | "asideOnTarget">): boolean {
  return move.state === "moved" || move.state === "reverted" || (move.state === "failed" && move.asideOnTarget);
}

/** Whether the server has a move that is not over: under way, waiting for a confirmation, or owing a cleanup. */
export async function openMoveOf(serverId: mongoose.Types.ObjectId): Promise<IServerMove | null> {
  return ServerMoveModel.findOne({
    serverId,
    $or: [{ state: { $in: [...ACTIVE] } }, ...AWAITING.$or, { pending: { $ne: [] } }],
  }).lean<IServerMove>();
}

/**
 * Who may confirm a move or go back, by the rights they hold now (not when
 * the move started): the project's owner or an admin, and for a move of a
 * run of "empty this host" whoever may empty a host (nodes.manage). Who
 * started a move and lost those rights since may not.
 */
export async function mayDecide(move: Pick<IServerMove, "projectKey" | "runId">, userId: string): Promise<boolean> {
  const role = await resolveProjectRole(move.projectKey, userId);
  if (role === "owner" || role === "admin") return true;
  return !!move.runId && (await checkPermission(userId, "nodes.manage"));
}

export async function latestMove(serverId: string): Promise<IServerMove | null> {
  if (!mongoose.isValidObjectId(serverId)) return null;
  return ServerMoveModel.findOne({ serverId }).sort({ createdAt: -1, _id: -1 });
}

/** Where the copy a move left behind is: the source after a move, the target after going back. */
export function leftOn(move: Pick<IServerMove, "asideOnTarget" | "from" | "to">): string {
  return move.asideOnTarget ? move.to : move.from;
}

export function waitsForMark(move: Pick<IServerMove, "state" | "step" | "errorCode">): boolean {
  return move.state === "reverting" && move.step === "revertSettingAside" && move.errorCode === MOVE_MARK_MISSING;
}

/**
 * The filter a move's mark is written under (beginMove, revertMove): the
 * server as it was read for the move's checks. Not marked nor being restored,
 * in a state a move may stop it from, on `host`, and with what its checks
 * were for: the keys of its ports and folder (keyedAs) and its route, by its
 * name or none. A server switched, renamed or given other ports since it was
 * read is not marked.
 */
export function markableAsRead(server: IServer, host: string): Record<string, unknown> {
  const routed = server.route?.name;
  return {
    _id: server._id,
    move: null,
    restoringSince: null,
    ...keyedAs(server),
    ...(routed ? { "route.name": routed } : { route: null }),
    status: { $in: ["running", "stopped", "error"] },
    ...onHost(host),
  };
}

/**
 * The server's record on `host` while it carries the move's mark: the filter
 * each switch of the record between the hosts is written under (stepSwitch,
 * finishReturn, revertStep, giveUpMove).
 */
export function markedOn(move: Pick<IServerMove, "_id" | "serverId">, host: string): Record<string, unknown> {
  return { _id: move.serverId, "move.id": move._id, ...onHost(host) };
}
