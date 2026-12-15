import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { HttpError } from "@/lib/api/errors";
import { placeLocation } from "@/lib/hosts";
import { logAction } from "@/lib/services/project.service";
import type { MoveView } from "@/lib/moves/types";
import { moves } from "./state";
import { notThere, messageOf, MOVE_PENDING } from "./failures";
import { hostOf, reachable, hostIdOf, hostRevoked, refOf, hostName } from "./hosts";
import { save, awaitsConfirmation, mayDecide, latestMove, leftOn } from "./record";
import { drive } from "./drive";
import { leftArchives } from "./cleanup";
import { viewOf } from "./view";

/** Confirming: the copy left behind is removed (design 6.7, step 10). */

/**
 * Removes what a move left behind, after a user confirmed it (design 6.7
 * step 10): the owner or an admin of the project, or for a move of a run
 * whoever holds nodes.manage (mayDecide).
 */
export async function confirmMove(serverId: string, userId: string): Promise<MoveView> {
  await connectDB();
  const move = await latestMove(serverId);
  if (!move || !awaitsConfirmation(move)) {
    throw new HttpError(409, "There is nothing to confirm: the move is not over or failed", MOVE_PENDING);
  }
  if (!(await mayDecide(move, userId))) throw new HttpError(403, "Forbidden");
  await confirmOne(move, userId);
  void drive(move._id.toString());
  return (await viewOf(move._id, userId))!;
}

/** Starts the removal of one move's copy left behind (the caller checked who may). */
export async function confirmOne(move: IServerMove, userId: string): Promise<void> {
  if (move.pending.length) {
    throw new HttpError(409, "The move's cleanup has not ended yet; try again once the host can be reached", MOVE_PENDING);
  }
  // A revoked host holds nothing left to remove: that is confirmed without it.
  if (!reachable(leftOn(move)) && !(await hostRevoked(leftOn(move)))) {
    throw new HttpError(503, "The host the copy is on cannot be reached right now", "HOST_UNREACHABLE");
  }
  const claimed = await ServerMoveModel.updateOne(
    { _id: move._id, state: move.state, pending: [] },
    {
      $set: { state: "confirming", driver: moves().driver, confirmedBy: userId, confirmedAt: new Date() },
      $unset: { error: 1 },
    },
  );
  if (claimed.modifiedCount === 0) throw new HttpError(409, "The move changed meanwhile; try again", MOVE_PENDING);
}

/**
 * Takes the move's mark out of the server's folder on the host it runs on
 * now, once the move is confirmed. A host that is away is owed nothing: the
 * mark that stays names a move that is over.
 */
export async function unmarkLive(move: IServerMove): Promise<void> {
  const server = await ServerModel.findById(move.serverId).select("host").lean<Pick<IServer, "host">>();
  if (!server) return;
  const hostId = hostIdOf(server);
  if (!reachable(hostId)) {
    console.log(`[move] ${move._id}: its mark stays in the server's folder on ${await hostName(hostId)}, which is away`);
    return;
  }
  await hostOf(hostId)
    .transfer.unmarkServer(move._id.toString(), refOf(move))
    .catch((err) => console.warn(`[move] ${move._id}: its mark could not be taken out of the server's folder:`, messageOf(err)));
}

export async function removeLeftCopy(move: IServerMove): Promise<void> {
  const hostId = leftOn(move);
  if (await hostRevoked(hostId)) {
    // Nothing of the panel's is on a revoked node: nothing to remove.
    await save(move, { state: "confirmed", step: "done" }, { $unset: { error: 1, errorCode: 1, errorParams: 1 } });
    await unmarkLive(move);
    return;
  }
  const host = hostOf(hostId);
  try {
    await host.transfer.removeAside(move._id.toString());
  } catch (err) {
    if (!notThere(err)) throw err;
  }
  for (const archive of await leftArchives(move, hostId)) {
    try {
      await host.backups.remove(placeLocation(archive.host, archive.path));
    } catch (err) {
      // Removed by a confirmation a restart came between.
      if (!notThere(err)) throw err;
    }
  }
  await save(move, { state: "confirmed", step: "done" }, { $unset: { error: 1, errorCode: 1, errorParams: 1 } });
  // What a cleanup an admin stopped waiting for left there stayed: said, and
  // no size of what was deleted (the move's size counts it too).
  const stayed = (move.waitGivenUp ?? [])
    .filter((w) => w.host === hostId)
    .flatMap((w) => [...(w.folder ? [w.folder] : []), ...(w.archives ?? [])]);
  await logAction(move.projectKey, "SERVER_MOVE_SOURCE_DELETED", (move.confirmedBy ?? move.startedBy).toString(), {
    serverId: move.serverId.toString(),
    name: move.serverName,
    host: await hostName(hostId),
    hostId,
    bytes: stayed.length ? null : (move.leftBytes ?? null),
    ...(stayed.length ? { stayed } : {}),
  }).catch((err) => console.error("[move] Could not write the audit log:", err));
  await unmarkLive(move);
}
