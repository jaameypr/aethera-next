import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { HttpError, badRequest, notFound, routingNeedsUpdate } from "@/lib/api/errors";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { isRemovedNode, placementFor } from "@/lib/nodes/node.service";
import { assertPortsFree } from "@/lib/services/port-check.service";
import { isPortKeyTaken, markKeys, portTakenRefusal } from "@/lib/services/port-reservations";
import { assertMoveNamesFree, withServerNamesLock } from "@/lib/services/server-folders.service";
import { assertProjectAdmin } from "@/lib/services/project-access";
import { assertNoAutopauseWhenHardened } from "@/lib/servers/hardening";
import type { MoveView } from "@/lib/moves/types";
import { speaksRouting } from "@/lib/routing/routes-sync";
import { assertProxyKindKnown, proxyKindsOn } from "@/lib/routing/proxy";
import { assertRouteQuota, assertRouteRoom } from "@/lib/routing/server-routing.service";
import { moves } from "./state";
import { MOVE_PENDING, MOVE_SAME_HOST } from "./failures";
import { reachable, hostIdOf, normaliseHost, syncLater } from "./hosts";
import { parseMoveRoute, assertGamePort, planMove } from "./routing";
import { openMoveOf, markableAsRead } from "./record";
import { drive } from "./drive";
import { viewOf } from "./view";

/** Starting a move: what it needs, the move's record and the server's mark. */

export const WARN_SECONDS_MAX = 300;

export interface MoveOptions {
  /** Seconds of chat warning before the stop; 0: none. */
  warnSeconds?: number;
  /** The run of "empty this host" it is part of. */
  runId?: mongoose.Types.ObjectId;
  /**
   * Another game port on the target, for one whose own port is taken there;
   * for a server reached by name moving to a host that does not route, the
   * port it gets there (needed). Not used for one that keeps its name.
   */
  port?: number;
  /**
   * The name a server reached by name gets on a host that routes, when not
   * its own (taken there). Not used for any other move.
   */
  route?: { name: string };
}

/**
 * Checks what a move needs, marks the server and starts the move in the
 * background. `done` ends when the move did (moved or failed). Permissions
 * are the caller's business (requestMove, host-empty.service).
 */
export async function beginMove(
  serverId: string,
  to: string,
  userId: string,
  options: MoveOptions = {},
): Promise<{ move: IServerMove; done: Promise<void> }> {
  await connectDB();
  const warnSeconds = options.warnSeconds ?? 0;
  if (!Number.isInteger(warnSeconds) || warnSeconds < 0 || warnSeconds > WARN_SECONDS_MAX) {
    throw badRequest(`The chat warning must be 0 to ${WARN_SECONDS_MAX} seconds`);
  }
  const target = normaliseHost(to);
  assertGamePort(options.port);
  const asked = parseMoveRoute(options.route);
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) throw notFound("Server not found");
  const from = hostIdOf(server);
  if (from === target) throw new HttpError(400, "The server is on that host already", MOVE_SAME_HOST);
  if (target !== LOCAL_HOST_ID && (await isRemovedNode(target))) throw badRequest("No such node");
  for (const id of [from, target]) {
    if (!reachable(id)) {
      throw new HttpError(503, "Both hosts must be reachable to move a server", "HOST_UNREACHABLE");
    }
  }
  // A PROXY switch the source may have set in its folder is turned off by the
  // first deploy on the target (proxyOff), which a runner too old for routing refuses.
  if (proxyKindsOn(server).length && !(await speaksRouting(target))) throw routingNeedsUpdate();
  // It would be started on the target: not with the image's autopause where the target hardens.
  await assertNoAutopauseWhenHardened(server, target);
  // Its start on the target would be refused for a PROXY kind it cannot tell: not after everything is copied.
  assertProxyKindKnown(server);
  if (await openMoveOf(server._id)) {
    throw new HttpError(
      409,
      "An earlier move of this server is not over: confirm it, go back, or wait for its cleanup",
      MOVE_PENDING,
    );
  }
  if (await BackupModel.exists({ serverId: server._id, status: { $in: ["pending", "in_progress"] } })) {
    throw new HttpError(409, "A backup of the server is being made; try again when it has ended", "BACKUP_RUNNING");
  }

  const routed = server.route?.name;
  const move = await withServerNamesLock(target, async () => {
    // Its ports, folder name and route name on the target: free now, and kept
    // for it by its mark until it is there (port-check, server-folders,
    // server-routing), as is a route's place there.
    const plan = await planMove(server, target, options.port, asked?.name);
    await assertPortsFree({ ports: plan.ports, host: target, exceptServerId: serverId });
    await assertMoveNamesFree(server, target, plan.route?.name);
    if (plan.route) {
      await assertRouteRoom(target);
      // A name of the project's there: within its quota on the target, as a new server's.
      await assertRouteQuota(target, server.projectKey, plan.route.name);
    }

    const created = await ServerMoveModel.create({
      serverId: server._id,
      projectKey: server.projectKey,
      identifier: server.identifier,
      serverName: server.name,
      from,
      to: target,
      startedBy: userId,
      ...(options.runId ? { runId: options.runId } : {}),
      // What it had, for going back; what it gets.
      previousPort: server.port,
      ...(routed ? { previousRoute: { name: routed } } : {}),
      ...(server.proxySetUp ? { previousProxySetUp: server.proxySetUp } : {}),
      ...(server.proxyStillOn?.length ? { previousProxyStillOn: server.proxyStillOn } : {}),
      ...(plan.port !== undefined ? { port: plan.port } : {}),
      ...(plan.route ? { route: plan.route } : {}),
      state: "moving",
      // It waits for its turn first, the server still running (MOVES_PER_NODE).
      step: "queued",
      driver: moves().driver,
      warnSeconds,
    });
    const mark = {
      id: created._id,
      to: target,
      since: new Date(),
      ...(plan.port !== undefined ? { port: plan.port } : {}),
      ...(plan.route ? { routeName: plan.route.name } : {}),
    };
    let marked;
    try {
      marked = await ServerModel.updateOne(
        // Switched, renamed or given other ports meanwhile: the checks were for what it had.
        markableAsRead(server, from),
        {
          $set: { move: mark },
          // Its ports on the target are reserved with the mark: another
          // panel process that gave one to another server meanwhile has it.
          $addToSet: { portKeys: { $each: markKeys(server, mark) } },
        },
      );
    } catch (err) {
      await ServerMoveModel.deleteOne({ _id: created._id });
      if (isPortKeyTaken(err)) throw portTakenRefusal(err);
      throw err;
    }
    if (marked.modifiedCount === 0) {
      await ServerMoveModel.deleteOne({ _id: created._id });
      throw new HttpError(
        409,
        "The server cannot be moved right now: it is starting, stopping, being restored or moved, or how players reach it changed",
        "SERVER_BUSY",
      );
    }
    return created;
  });

  // Its node must not start it on its own any more (alone.ts).
  syncLater(from);
  const done = drive(move._id.toString());
  return { move, done };
}

/**
 * A user's move of one server (design 6.10): the project's owner or an
 * admin, onto a host open to the project and online. A server reached by
 * name takes `route.name` there when its own is taken there, or `port` on a
 * host that does not route (planMove).
 */
export async function requestMove(
  serverId: string,
  to: unknown,
  userId: string,
  options: { warnSeconds?: unknown; port?: unknown; route?: unknown } = {},
): Promise<MoveView> {
  await connectDB();
  const server = await ServerModel.findById(serverId).select("projectKey").lean<IServer>();
  if (!server) throw notFound("Server not found");
  await assertProjectAdmin(server.projectKey, userId);
  const target = normaliseHost(to);
  const warn = options.warnSeconds ?? 0;
  if (typeof warn !== "number" || !Number.isInteger(warn) || warn < 0 || warn > WARN_SECONDS_MAX) {
    throw badRequest(`The chat warning must be 0 to ${WARN_SECONDS_MAX} seconds`);
  }
  assertGamePort(options.port);
  const route = parseMoveRoute(options.route);
  if (target !== LOCAL_HOST_ID) await placementFor(server.projectKey, target, { mustBeOnline: true });
  const { move } = await beginMove(serverId, target, userId, {
    warnSeconds: warn,
    port: options.port,
    ...(route ? { route } : {}),
  });
  return (await viewOf(move._id, userId))!;
}
