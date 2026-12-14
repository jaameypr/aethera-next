import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel } from "@/lib/db/models/server-move";
import { HttpError, badRequest, notFound } from "@/lib/api/errors";
import { LOCAL_HOST_ID, onHost } from "@/lib/hosts";
import { CONTAINER_PREFIX_MC } from "@/host/container-spec";
import { isRoutableServer, normaliseRouteName, ROUTER_PORT, ROUTES_MAX } from "@/host/rules/routing";
import { assertPortsFree } from "@/lib/services/port-check.service";
import {
  isPortKeyTaken,
  keyedAs,
  keysOn,
  ownPorts,
  portTakenRefusal,
  serverChanged,
} from "@/lib/services/port-reservations";
import { assertNotMoving } from "@/lib/services/server-move-gate";
import { assertStillOn, withServerNamesLock } from "@/lib/services/server-folders.service";
import { logAction } from "@/lib/services/project.service";
import { hostRouting, playersDomainOf, syncRoutes } from "./routes-sync";
import { serverAddress } from "./address";

/**
 * Servers reached by hostname (hostname routing): which names a host has
 * taken, how many routes it takes, and the switch of a server between its own
 * port and a name. Every change of a host's names runs under the host's
 * server-names lock, and ends with the host being sent its routes.
 */

export const ROUTE_NAME_TAKEN = "ROUTE_NAME_TAKEN";
export const ROUTES_FULL = "ROUTES_FULL";
export const ROUTING_OFF = "ROUTING_OFF";
export const ROUTE_NAME_INVALID = "ROUTE_NAME_INVALID";
export const ROUTE_CONTAINER_NAME = "ROUTE_CONTAINER_NAME";
export const SERVER_RUNNING = "SERVER_RUNNING";

/** `<host>:<name>`: what the database keeps one of per route name and host. */
export function routeKeyOf(host: string | null | undefined, name: string): string {
  return `${host || LOCAL_HOST_ID}:${name}`;
}

function hostKey(host: string | null | undefined): string {
  return host || LOCAL_HOST_ID;
}

/**
 * Moves under way that may bring a server's route back to a host it has left:
 * a move from the host, which goes back there when it fails after the switch
 * (its `previousRoute`), and a going back from the host, which an admin may
 * give up, putting the server there again (its `targetRoute`). Until such a
 * move ends, the host keeps that name, and a route's place, for the server.
 */
function mayBringBack(key: string, name?: string) {
  const named = (field: string) => ({ [field]: name ?? { $type: "string" as const } });
  return {
    $or: [
      { from: key, state: "moving", ...named("previousRoute.name") },
      { to: key, state: "reverting", ...named("targetRoute.name") },
    ],
  };
}

/**
 * Whether no other server of the host has the name, and none on its way to the
 * host takes it. It sees every server the host's wish takes (routes-sync
 * wishFor: on the host, by its name), whatever its routeKey says, and the
 * names moves under way keep for their servers (mayBringBack).
 */
export async function isRouteNameFree(
  host: string | null | undefined,
  name: string,
  exceptServerId?: string,
): Promise<boolean> {
  await connectDB();
  const key = hostKey(host);
  const other = await ServerModel.exists({
    ...(exceptServerId ? { _id: { $ne: exceptServerId } } : {}),
    $or: [
      { routeKey: routeKeyOf(key, name) },
      { ...onHost(key), "route.name": name },
      // A server on its way here takes the name it was given for the move, or its
      // own; one given a port of its own here (`move.port`) takes none.
      { "move.to": key, "move.routeName": name },
      { "move.to": key, "move.routeName": null, "move.port": null, "route.name": name },
    ],
  });
  if (other) return false;
  const kept = await ServerMoveModel.exists({
    ...(exceptServerId ? { serverId: { $ne: exceptServerId } } : {}),
    ...mayBringBack(key, name),
  });
  return !kept;
}

/**
 * The routes a host holds: its servers reached by name, those on their way to
 * it with a name (by their mark, or by a move that gives them one there; not
 * one given a port of its own there), and those away on a move that may bring
 * theirs back (mayBringBack). Each server counts once.
 */
export async function routesHeld(host: string | null | undefined): Promise<number> {
  await connectDB();
  const key = hostKey(host);
  const [servers, moves] = await Promise.all([
    ServerModel.find({
      $or: [
        { ...onHost(key), "route.name": { $type: "string" } },
        { "move.to": key, "move.port": null, "route.name": { $type: "string" } },
        { "move.to": key, "move.routeName": { $type: "string" } },
      ],
    })
      .select("_id")
      .lean<{ _id: mongoose.Types.ObjectId }[]>(),
    ServerMoveModel.find({
      $or: [...mayBringBack(key).$or, { to: key, state: "moving", "route.name": { $type: "string" } }],
    })
      .select("serverId")
      .lean<{ serverId: mongoose.Types.ObjectId }[]>(),
  ]);
  return new Set([...servers.map((s) => s._id.toString()), ...moves.map((m) => m.serverId.toString())]).size;
}

/**
 * Whether a server comes to the host with 25565 as its own game port, or may
 * come back to it with it: one on its way there (by its mark: the port given
 * for the move, or its own), one away on a move that goes back to it if it
 * fails, or on a going back an admin may give up (as mayBringBack, by port).
 * The host keeps 25565 for it meanwhile, as it keeps a name: a router taking
 * it would leave the server no port there.
 */
export async function routerPortHeld(host: string | null | undefined): Promise<boolean> {
  await connectDB();
  const key = hostKey(host);
  const coming = await ServerModel.exists({
    "move.to": key,
    $or: [
      { "move.port": ROUTER_PORT },
      { "move.port": null, "move.routeName": null, port: ROUTER_PORT, "route.name": { $not: { $type: "string" } } },
    ],
  });
  if (coming) return true;
  const back = await ServerMoveModel.exists({
    $or: [
      { from: key, state: "moving", previousRoute: null, previousPort: ROUTER_PORT },
      { to: key, state: "reverting", targetRoute: null, targetPort: ROUTER_PORT },
    ],
  });
  return !!back;
}

/** Refuses (409, ROUTE_NAME_TAKEN) a name another server of the host has. */
export async function assertRouteNameFree(
  host: string | null | undefined,
  name: string,
  exceptServerId?: string,
): Promise<void> {
  if (!(await isRouteNameFree(host, name, exceptServerId))) {
    throw new HttpError(409, "Another server of this host has that name", ROUTE_NAME_TAKEN);
  }
}

/** Refuses (409, ROUTES_FULL) one more routed server on a host that holds ROUTES_MAX (routesHeld). */
export async function assertRouteRoom(host: string | null | undefined): Promise<void> {
  if ((await routesHeld(host)) >= ROUTES_MAX) {
    throw new HttpError(409, `A host reaches at most ${ROUTES_MAX} servers by name`, ROUTES_FULL);
  }
}

/** The text a refused route name gets. */
export function parseRouteName(value: unknown): string {
  const name = normaliseRouteName(value);
  if (!name) {
    throw new HttpError(
      400,
      "A name is one to 63 letters, digits or dashes, not starting or ending with a dash, and not with two dashes as its third and fourth character",
      ROUTE_NAME_INVALID,
    );
  }
  return name;
}

/**
 * Refuses (409, ROUTE_CONTAINER_NAME) a server the router could not reach: its
 * container's name is longer than a DNS label or ends in a dash.
 */
export function assertRoutableContainer(server: { projectKey: string; identifier: string }): void {
  const container = `${CONTAINER_PREFIX_MC}${server.projectKey}-${server.identifier}`;
  if (container.length > 63 || container.endsWith("-") || !isRoutableServer(server)) {
    throw new HttpError(
      409,
      "This server's project key and identifier are too long to be reached by name.",
      ROUTE_CONTAINER_NAME,
    );
  }
}

/** Refuses (409, ROUTING_OFF) a host that does not route by name. */
export async function assertHostRoutes(host: string | null | undefined): Promise<void> {
  const routing = await hostRouting(hostKey(host));
  if (routing === "on") return;
  throw new HttpError(
    409,
    routing === "off"
      ? "This host has no players' domain, so servers cannot be reached by name on it"
      : "The runner of this host must be updated before it can route by name",
    ROUTING_OFF,
  );
}

/** Sends the host its routes; a failure is logged, the change stays (the next connect sends it again). */
export async function syncAfterChange(host: string | null | undefined): Promise<void> {
  await syncRoutes(hostKey(host)).catch((err) =>
    console.warn(`[routing] Sending the routes to host ${hostKey(host)} failed:`, err),
  );
}

type Stored = Pick<
  IServer,
  | "_id"
  | "name"
  | "projectKey"
  | "identifier"
  | "host"
  | "port"
  | "rconPort"
  | "status"
  | "route"
  | "move"
  | "restoringSince"
  | "containerId"
>;

/** What the project's activity says of a change: to a name, a new name, or back to a port. */
interface Change {
  change: "routed" | "renamed" | "port";
  from: string;
  to: string;
}

async function load(serverId: string): Promise<Stored> {
  await connectDB();
  const server = /^[0-9a-f]{24}$/.test(serverId)
    ? await ServerModel.findById(serverId).lean<Stored>()
    : null;
  if (!server) throw notFound("Server not found");
  return server;
}

function busy(): HttpError {
  return new HttpError(409, "Stop the server first: it can only be switched while it is stopped", SERVER_RUNNING);
}

/** The server may be switched now: stopped or in error, not restoring (the update repeats it atomically). */
const SWITCHABLE = { status: { $in: ["stopped", "error"] }, restoringSince: null, move: null };

export interface RoutingResult {
  route: { name: string } | null;
  port: number;
  address: string | null;
}

/** The address players connect to a node by; null for the panel's machine and for a node without one. */
export async function hostAddressOf(hostId: string): Promise<string | null> {
  if (hostId === LOCAL_HOST_ID || !mongoose.Types.ObjectId.isValid(hostId)) return null;
  const node = await NodeModel.findById(hostId).select("address").lean<{ address?: string }>();
  return node?.address ?? null;
}

async function resultOf(serverId: string): Promise<RoutingResult> {
  const server = await load(serverId);
  const key = hostKey(server.host);
  const [domain, address] = await Promise.all([playersDomainOf(key), hostAddressOf(key)]);
  return {
    route: server.route?.name ? { name: server.route.name } : null,
    port: server.port,
    address: serverAddress(server, { address, playersDomain: domain }),
  };
}

/**
 * Switches a server between its own port and a name, or renames it.
 * Body `{ mode: "routed", name }` or `{ mode: "port", port }`. A switch needs
 * the server stopped; a rename works at any state and changes nothing the
 * container was built from. Checked and written for the host the server is on
 * under that host's lock: one a move took elsewhere meanwhile is refused.
 */
export async function setServerRouting(serverId: string, body: unknown, actorId: string): Promise<RoutingResult> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Not a change");
  const { mode } = body as { mode?: unknown };
  if (mode !== "routed" && mode !== "port") throw badRequest('The mode is "routed" or "port"');

  const first = await load(serverId);
  const host = first.host ?? null;
  let changed: Change | null = null;

  if (mode === "routed") {
    const name = parseRouteName((body as { name?: unknown }).name);
    changed = await withServerNamesLock(host, async (): Promise<Change | null> => {
      const server = await load(serverId);
      assertNotMoving(server);
      assertStillOn(server, host);
      await assertHostRoutes(host);
      if (server.route?.name) {
        // A rename: the container keeps what it was built from.
        if (server.route.name === name) return null;
        await assertRouteNameFree(host, name, serverId);
        const done = await updateOne(serverId, { move: null, "route.name": server.route.name, ...onHost(host) }, {
          $set: { "route.name": name, routeKey: routeKeyOf(host, name) },
        });
        if (!done) throw busy();
        return { change: "renamed", from: server.route.name, to: name };
      }
      if (!["stopped", "error"].includes(server.status) || server.restoringSince) throw busy();
      assertRoutableContainer(server);
      await assertRouteNameFree(host, name, serverId);
      await assertRouteRoom(host);
      // Its game port is no longer its own: only its other ports stay reserved.
      const reserved = keysOn(host, ownPorts({ ...server, port: ROUTER_PORT, route: { name } }));
      const done = await updateOne(serverId, { ...SWITCHABLE, ...keyedAs(server), ...onHost(host) }, {
        $set: { route: { name }, routeKey: routeKeyOf(host, name), port: ROUTER_PORT, portKeys: reserved },
        $inc: { configRevision: 1 },
      });
      if (!done) throw await notSwitched(serverId);
      return { change: "routed", from: String(server.port), to: name };
    });
  } else {
    const port = (body as { port?: unknown }).port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw badRequest("A port must be a whole number between 1 and 65535");
    }
    changed = await withServerNamesLock(host, async (): Promise<Change> => {
      const server = await load(serverId);
      assertNotMoving(server);
      assertStillOn(server, host);
      if (!server.route?.name) throw badRequest("The server is reached by its own port already");
      if (!["stopped", "error"].includes(server.status) || server.restoringSince) throw busy();
      if (port === server.rconPort) throw badRequest("The game port and the RCON port must differ");
      await assertPortsFree({ ports: [port], host, exceptServerId: serverId, ignoreContainerId: server.containerId ?? undefined });
      // The game port is reserved in the same write that gives it: another
      // process that gave it to another server meanwhile has it.
      const reserved = keysOn(host, ownPorts({ ...server, port, route: null }));
      const done = await updateOne(serverId, { ...SWITCHABLE, ...keyedAs(server), ...onHost(host) }, {
        $set: { port, portKeys: reserved },
        $unset: { route: 1, routeKey: 1 },
        $inc: { configRevision: 1 },
      });
      if (!done) throw await notSwitched(serverId);
      return { change: "port", from: server.route.name, to: String(port) };
    });
  }

  if (changed) {
    await syncAfterChange(host);
    // A new address for the players: who did it, from what, to what.
    await logAction(first.projectKey, "SERVER_ROUTING_CHANGED", actorId, {
      serverId,
      serverName: first.name,
      ...changed,
    }).catch((err) => console.error("[routing] Could not write the audit log:", err));
  }
  return resultOf(serverId);
}

/** Why a switch found no record as it was read: not stopped (or moving), or changed meanwhile. */
async function notSwitched(serverId: string): Promise<HttpError> {
  const now = await ServerModel.findOne({ _id: serverId, ...SWITCHABLE }).select("_id").lean();
  return now ? serverChanged() : busy();
}

async function updateOne(
  serverId: string,
  guard: Record<string, unknown>,
  update: Record<string, unknown>,
): Promise<boolean> {
  try {
    const result = await ServerModel.updateOne({ _id: serverId, ...guard }, update);
    return result.matchedCount > 0;
  } catch (err) {
    // Another server holds the port (given to it by another panel process).
    if (isPortKeyTaken(err)) throw portTakenRefusal(err);
    if ((err as { code?: number }).code === 11000) {
      throw new HttpError(409, "Another server of this host has that name", ROUTE_NAME_TAKEN);
    }
    throw err;
  }
}
