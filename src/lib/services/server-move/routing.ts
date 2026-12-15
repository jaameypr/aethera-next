import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import type { IServerMove } from "@/lib/db/models/server-move";
import { HttpError, badRequest, notFound } from "@/lib/api/errors";
import { ROUTER_PORT } from "@/host/rules/routing";
import { publishedPorts, type PublishedPort } from "@/host/rules/ports";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { placementFor } from "@/lib/nodes/node.service";
import { assertProjectAdmin } from "@/lib/services/project-access";
import type { MoveAddressView, MovePreview, MoveView } from "@/lib/moves/types";
import { serverAddress } from "@/lib/routing/address";
import { hostRouting, playersDomainOf } from "@/lib/routing/routes-sync";
import {
  hostAddressOf,
  isRouteNameFree,
  parseRouteName,
  routeKeyOf,
  syncAfterChange,
} from "@/lib/routing/server-routing.service";
import { MOVE_SAME_HOST, PORT_NEEDED, PORT_NEEDED_TEXT } from "./failures";
import { hostIdOf, normaliseHost } from "./hosts";

/**
 * How players reach a moved server: its name or port on the target
 * (planMove), what its record gets there, back on the source or there again
 * (onTarget, onSource, againOnTarget), and what players type before and
 * after a move (movePreview, reachOf).
 */

/** A change to a server's record beside its host and folder key (serverToHost). */
export interface RecordChange {
  set: Record<string, unknown>;
  unset: Record<string, 1>;
}

/**
 * The ports the server publishes once `change` (onTarget, onSource,
 * againOnTarget) is written to its record as `current` has it: its game port
 * there unless it is reached by name there, and its RCON port. What the switch
 * reserves where it goes (serverToHost).
 */
export function portsAfter(
  current: Pick<IServer, "port" | "rconPort" | "route"> | null,
  change: RecordChange,
): PublishedPort[] {
  const port = typeof change.set.port === "number" ? change.set.port : current?.port;
  if (typeof port !== "number") return [];
  const named = change.set["route.name"] ?? (change.set.route as { name?: unknown } | undefined)?.name;
  const routed = "route" in change.unset ? false : typeof named === "string" || !!current?.route?.name;
  return publishedPorts({ port, rconPort: current?.rconPort, routed });
}

/**
 * The record's route under `name`: only the name changes on a record that is
 * reached by name now (what its next start settles stays), a new route on one
 * that is not.
 */
function routeNamed(current: Pick<IServer, "route"> | null, name: string): Record<string, unknown> {
  return current?.route ? { "route.name": name } : { route: { name } };
}

/**
 * What the server's record gets on the target with the switch: its route
 * there (`route`, under the target's routeKey), or the game port it gets
 * there with its route dropped (a server reached by name on a host that does
 * not route), or the port picked for it.
 */
export function onTarget(move: IServerMove, current: Pick<IServer, "route"> | null): RecordChange {
  if (move.route) {
    return { set: { ...routeNamed(current, move.route.name), routeKey: routeKeyOf(move.to, move.route.name) }, unset: {} };
  }
  return {
    set: move.port ? { port: move.port } : {},
    unset: move.previousRoute ? { route: 1, routeKey: 1 } : {},
  };
}

/**
 * What the server's record gets back on the source (going back, or returning
 * after a failure): what the move says it had there. Its route there
 * (`previousRoute`) under the source's routeKey, or its port then and no
 * route: a name it took on the target since never goes with it. The PROXY
 * switches the source's folder may have on (`previousProxySetUp`,
 * `previousProxyStillOn`) are owed again, though a deploy on the target turned
 * off the target's and cleared the record's: the next deploys there turn them
 * off (a redundant turning off is harmless). The record's own stay owed too.
 */
export function onSource(
  move: IServerMove,
  current: Pick<IServer, "route" | "proxySetUp" | "proxyStillOn"> | null,
): RecordChange {
  const setUp = current?.proxySetUp ?? move.previousProxySetUp;
  const had = current?.proxyStillOn ?? [];
  const owed = [...(move.previousProxySetUp ? [move.previousProxySetUp] : []), ...(move.previousProxyStillOn ?? [])];
  const stillOn = [...new Set([...had, ...owed])].filter((kind) => kind !== setUp);
  const proxy = {
    ...(move.previousProxySetUp && !current?.proxySetUp ? { proxySetUp: move.previousProxySetUp } : {}),
    ...(stillOn.some((kind) => !had.includes(kind)) ? { proxyStillOn: stillOn } : {}),
  };
  if (move.previousRoute) {
    const name = move.previousRoute.name;
    return {
      set: {
        ...routeNamed(current, name),
        routeKey: routeKeyOf(move.from, name),
        port: move.previousPort ?? ROUTER_PORT,
        ...proxy,
      },
      unset: {},
    };
  }
  // The port asked for going back, when its own was taken there (revertMove).
  const port = move.backPort ?? move.previousPort;
  return { set: { ...(port ? { port } : {}), ...proxy }, unset: { route: 1, routeKey: 1 } };
}

/**
 * What the server's record gets on the target again when an admin gives up a
 * going back (giveUpMove): what it had there when going back began
 * (`targetRoute`, `targetPort`; a going back begun before they were kept: the
 * move's port, its route being none).
 */
export function againOnTarget(move: IServerMove, current: Pick<IServer, "route"> | null): RecordChange {
  if (move.targetRoute) {
    const name = move.targetRoute.name;
    return {
      set: { ...routeNamed(current, name), routeKey: routeKeyOf(move.to, name), port: move.targetPort ?? ROUTER_PORT },
      unset: {},
    };
  }
  const port = move.targetPort ?? move.port;
  return { set: port ? { port } : {}, unset: { route: 1, routeKey: 1 } };
}

/** The record's route went from one host to the other: both are sent their routes (a failure is logged). */
export async function syncHosts(move: Pick<IServerMove, "from" | "to">): Promise<void> {
  await syncAfterChange(move.from);
  await syncAfterChange(move.to);
}

/** `route` of a move's request: `{ name }` with a name (400 ROUTE_NAME_INVALID otherwise); absent: none. */
export function parseMoveRoute(value: unknown): { name: string } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest('The route is { "name": … }');
  const { name, ...rest } = value as { name?: unknown };
  if (Object.keys(rest).length) throw badRequest(`Unknown fields of the route: ${Object.keys(rest).join(", ")}`);
  return { name: parseRouteName(name) };
}

export function assertGamePort(port: unknown): asserts port is number | undefined {
  if (port === undefined) return;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw badRequest("A port must be a whole number between 1 and 65535");
  }
}

/** What a server gets on the target, and the ports checked there for it. */
interface MovePlan {
  /** Its name there, on a host that routes; null: it is reached by a port of its own there. */
  route: { name: string } | null;
  /** The game port it gets there, when not its own (always, for a route dropped). */
  port?: number;
  ports: number[];
}

/**
 * A server reached by name keeps its name on a host that routes (or takes
 * `name`, its own being taken there): no game port is checked there. Anywhere
 * else it needs a port of its own (400 PORT_NEEDED without one). A server of
 * its own port keeps it, or takes `port`; on a host that routes, never 25565
 * (the router's: port-check refuses it).
 */
export async function planMove(server: IServer, target: string, port: number | undefined, name: string | undefined): Promise<MovePlan> {
  const rcon = typeof server.rconPort === "number" ? [server.rconPort] : [];
  const routed = server.route?.name;
  if (routed && (await hostRouting(target)) === "on") return { route: { name: name ?? routed }, ports: rcon };
  if (routed) {
    if (port === undefined) throw new HttpError(400, PORT_NEEDED_TEXT, PORT_NEEDED);
    if (port === server.rconPort) throw badRequest("The game port cannot be the server's RCON port");
    return { route: null, port, ports: [port, ...rcon] };
  }
  // Its own port is no other port.
  const other = port !== undefined && port !== server.port ? port : undefined;
  if (other !== undefined && other === server.rconPort) {
    throw badRequest("The game port cannot be the server's RCON port");
  }
  return { route: null, ...(other !== undefined ? { port: other } : {}), ports: [other ?? server.port, ...rcon] };
}

/**
 * What a move of the server to `to` would give, before it starts (the move
 * dialog): what players type now and after it, whether the target routes by
 * name, and whether the name the server would have there is another's. For
 * whoever may move the server, onto a host open to its project. `name`: the
 * name asked for there; `port`: the game port asked for there.
 */
export async function movePreview(
  serverId: string,
  to: unknown,
  userId: string,
  options: { name?: unknown; port?: unknown } = {},
): Promise<MovePreview> {
  await connectDB();
  const server = mongoose.isValidObjectId(serverId)
    ? await ServerModel.findById(serverId).select("projectKey host port route").lean<IServer>()
    : null;
  if (!server) throw notFound("Server not found");
  await assertProjectAdmin(server.projectKey, userId);
  const target = normaliseHost(to);
  const from = hostIdOf(server);
  if (from === target) throw new HttpError(400, "The server is on that host already", MOVE_SAME_HOST);
  if (target !== LOCAL_HOST_ID) await placementFor(server.projectKey, target, { mustBeOnline: false });
  const name = options.name === undefined ? undefined : parseRouteName(options.name);
  assertGamePort(options.port);
  const port = options.port;

  const routing = await hostRouting(target);
  const routed = server.route?.name;
  // As planMove gives it: its name there, or a port of its own (one given, for a server reached by name).
  const there = routed && routing === "on" ? (name ?? routed) : null;
  const after: Reach = there
    ? { port: ROUTER_PORT, route: { name: there } }
    : routed
      ? port === undefined
        ? null
        : { port }
      : { port: port ?? server.port };
  const before: Reach = routed ? { port: server.port, route: { name: routed } } : { port: server.port };
  return {
    address: await addressesOf(from, target, before, after),
    target: { routing, nameTaken: there ? !(await isRouteNameFree(target, there, serverId, server.projectKey)) : false },
  };
}

/** How players reach a server on a host: by its name there, or by a port of its own; null: not known yet. */
type Reach = { port: number; route?: { name: string } | null } | null;

async function addressOn(hostId: string, reach: Reach): Promise<string | null> {
  if (!reach) return null;
  const [playersDomain, address] = await Promise.all([playersDomainOf(hostId), hostAddressOf(hostId)]);
  return serverAddress(reach, { address, playersDomain });
}

/** What players type before a move, on its source (`before`), and after it, on its target (`after`). */
async function addressesOf(from: string, to: string, before: Reach, after: Reach): Promise<MoveAddressView> {
  const [was, will] = await Promise.all([addressOn(from, before), addressOn(to, after)]);
  return { before: was, after: will };
}

/** How players reach the server as its move's record says: on the source before it, on the target after it. */
async function reachesOf(move: IServerMove): Promise<{ before: Reach; after: Reach }> {
  // A move from before moves kept the server's port: its port now.
  const own =
    move.previousPort ??
    (await ServerModel.findById(move.serverId).select("port").lean<{ port: number }>())?.port ??
    null;
  const before: Reach = move.previousRoute
    ? { port: ROUTER_PORT, route: move.previousRoute }
    : own === null
      ? null
      : { port: own };
  const port = move.port ?? own;
  const after: Reach = move.route ? { port: ROUTER_PORT, route: move.route } : port === null ? null : { port };
  return { before, after };
}

/**
 * What players typed before a move ended and type after it: from the source
 * to the target (`there`), or for a going back from what the server had on the
 * target when it began (its name or port there since) to the source (`back`).
 */
export async function addressChange(move: IServerMove, went: "there" | "back"): Promise<MoveAddressView> {
  const { before, after } = await reachesOf(move);
  if (went === "there") return addressesOf(move.from, move.to, before, after);
  const onTarget: Reach = move.targetRoute
    ? { port: ROUTER_PORT, route: move.targetRoute }
    : move.targetPort !== undefined
      ? { port: move.targetPort }
      : after;
  // Back on another port of its own there, when its own was taken (revertMove).
  const back: Reach = !move.previousRoute && move.backPort !== undefined ? { port: move.backPort } : before;
  const [was, will] = await Promise.all([addressOn(move.to, onTarget), addressOn(move.from, back)]);
  return { before: was, after: will };
}

/** A move's addresses and target as its record says: what the server had, and what it gets. */
export async function reachOf(move: IServerMove): Promise<Pick<MoveView, "address" | "target">> {
  const { before, after } = await reachesOf(move);
  const [address, routing, nameTaken] = await Promise.all([
    addressesOf(move.from, move.to, before, after),
    hostRouting(move.to),
    move.route
      ? isRouteNameFree(move.to, move.route.name, move.serverId.toString(), move.projectKey).then((free) => !free)
      : false,
  ]);
  return { address, target: { routing, nameTaken } };
}
