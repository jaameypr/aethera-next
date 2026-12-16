import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { getSystemSettings, SystemSettingsModel } from "@/lib/db/models/system-settings";
import { ROUTING_PROTOCOL } from "@/host/protocol/messages";
import type { RoutingState, RoutingWish } from "@/host/types";
import { hostFor, localHostOff, LOCAL_HOST_ID, onHost, serverRef } from "@/lib/hosts";
import { localNodeRoute } from "@/lib/nodes/local-node";
import { isOnline } from "@/lib/nodes/presence";
import { runnerFactsOf } from "@/lib/nodes/runner-support";
import { isRoutableContainer } from "./routable";

/**
 * The routes of each host (hostname routing): what the panel wishes of a
 * host's router, worked out from the records, and the sending of it. The
 * panel sends the whole wish, never a change, so a host that was away, or
 * lost its file, is brought right by sending it again.
 */

interface Sent {
  /** The last wish the host took, as JSON. */
  wish: Map<string, string>;
  /** The host's answer to it, and when. */
  state: Map<string, { state: RoutingState; at: number }>;
  /** Per host, the calls in line: one runs at a time. */
  chain: Map<string, Promise<unknown>>;
}

declare global {
  var __aetheraRoutesSync: Sent | undefined;
}

function sent(): Sent {
  return (globalThis.__aetheraRoutesSync ??= { wish: new Map(), state: new Map(), chain: new Map() });
}

type NodeFacts = Pick<INode, "state" | "playersDomain" | "routingOffPending" | "runnerProtocol">;

async function nodeOf(nodeId: string): Promise<NodeFacts | null> {
  await connectDB();
  if (!/^[0-9a-f]{24}$/.test(nodeId)) return null;
  return NodeModel.findById(nodeId).select("state playersDomain routingOffPending runnerProtocol").lean<NodeFacts>();
}

/** What a host's records say: its domain and whether turning the router off is still owed. */
async function recordOf(hostId: string): Promise<{ domain: string | null; offPending: boolean; node: NodeFacts | null }> {
  if (hostId === LOCAL_HOST_ID) {
    if (localHostOff()) return { domain: null, offPending: false, node: null };
    const system = await getSystemSettings();
    return { domain: system.playersDomain, offPending: system.routingOffPending, node: null };
  }
  const node = await nodeOf(hostId);
  if (!node || (node.state !== "active" && node.state !== "pending")) {
    return { domain: null, offPending: false, node };
  }
  return { domain: node.playersDomain ?? null, offPending: node.routingOffPending === true, node };
}

/** What the runner speaks: what it said at its session, else what the record kept; unknown: new enough. */
export function protocolOf(nodeId: string, node: NodeFacts | null): number {
  return runnerFactsOf(nodeId)?.protocol ?? node?.runnerProtocol ?? ROUTING_PROTOCOL;
}

/** The domain players reach a host's servers under: a node's, or the system's for the panel's machine. */
export async function playersDomainOf(hostId: string): Promise<string | null> {
  return (await recordOf(hostId)).domain;
}

/** needs-update: a host with a domain whose runner (protocol) is too old to route. */
export function routingOf(domain: string | null, protocol: number): "on" | "off" | "needs-update" {
  if (!domain) return "off";
  return protocol < ROUTING_PROTOCOL ? "needs-update" : "on";
}

export async function hostRouting(hostId: string): Promise<"on" | "off" | "needs-update"> {
  const { domain, node } = await recordOf(hostId);
  return routingOf(domain, node ? protocolOf(hostId, node) : ROUTING_PROTOCOL);
}

/**
 * Whether the host takes the routing orders and the routing fields of a
 * container spec (a PROXY switch turned off, `proxyOff`), with a domain or
 * without: the panel's machine always, a node whose runner speaks
 * ROUTING_PROTOCOL.
 */
export async function speaksRouting(hostId: string): Promise<boolean> {
  if (hostId === LOCAL_HOST_ID) return true;
  return protocolOf(hostId, await nodeOf(hostId)) >= ROUTING_PROTOCOL;
}

/**
 * What the host's router is to do: its domain and a route for each routed
 * server on it, by name. A name two servers of the host claim is wished for
 * neither (and logged): the order of the records never decides who has a
 * hostname. The name checks (server-routing isRouteNameFree) see the same
 * servers, so the panel makes no such pair itself. A server the router cannot
 * reach by its container's name (isRoutableContainer) is left out (and
 * logged): one such route would make a node's guard refuse the whole wish,
 * and no route of the host would change.
 *
 * The panel's own machine also gets the route to its CloudNet node's proxy
 * (#64); no node's wish ever has that field. A server that has the name
 * keeps it.
 */
export async function wishFor(hostId: string): Promise<RoutingWish> {
  const domain = await playersDomainOf(hostId);
  if (!domain) return { domain: null, routes: [] };
  await connectDB();
  const servers = await ServerModel.find({ ...onHost(hostId), "route.name": { $type: "string" } })
    .select("projectKey identifier route")
    .lean<Pick<IServer, "_id" | "projectKey" | "identifier" | "route">[]>();
  const claims = new Map<string, number>();
  for (const server of servers) claims.set(server.route!.name, (claims.get(server.route!.name) ?? 0) + 1);
  for (const [name, count] of claims) {
    if (count > 1) {
      console.error(`[routing] ${count} servers of host ${hostId} claim the name "${name}": it is routed to none of them`);
    }
  }
  const routable = (server: (typeof servers)[number]) => {
    if (isRoutableContainer(server)) return true;
    console.error(
      `[routing] Server ${server._id} of host ${hostId} cannot be reached by name (its project key and identifier are too long, or hold more than a-z, 0-9 and -): it is left out of the routes`,
    );
    return false;
  };
  const routes = servers
    .filter((server) => claims.get(server.route!.name) === 1 && routable(server))
    .map((server) => ({ name: server.route!.name, server: serverRef(server) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const cloudnet = hostId === LOCAL_HOST_ID ? await localNodeRoute() : null;
  if (!cloudnet) return { domain, routes };
  if (claims.has(cloudnet.name)) {
    console.error(`[routing] A server of this machine has the name "${cloudnet.name}" of the CloudNet network ${cloudnet.networkId}: it is not routed to CloudNet`);
    return { domain, routes };
  }
  return { domain, routes, cloudnet: { name: cloudnet.name, port: cloudnet.port, proxyProtocol: cloudnet.proxyProtocol } };
}

async function sendWish(hostId: string, force: boolean, check: boolean): Promise<RoutingState | null> {
  const { domain, offPending, node } = await recordOf(hostId);
  if (hostId !== LOCAL_HOST_ID) {
    // A node the panel cannot give this work: nothing is sent, its servers keep their records.
    if (!node || node.state !== "active" || !isOnline(hostId)) return null;
    if (protocolOf(hostId, node) < ROUTING_PROTOCOL) return null;
  } else if (localHostOff()) {
    return null;
  }
  if (!domain && !offPending) return null;

  const wish = await wishFor(hostId);
  const json = JSON.stringify(wish);
  const s = sent();
  if (!offPending && !force && s.wish.get(hostId) === json) {
    if (!check) return s.state.get(hostId)?.state ?? null;
    // The router's state now, a cheap read: a crash after the last wish is seen.
    const now = await hostFor({ host: hostId }).routing.status();
    s.state.set(hostId, { state: now, at: Date.now() });
    if (now.router === "running") return now;
    // It does not run (it crashed, or the host lost its file): the whole wish again.
  }

  const state = await hostFor({ host: hostId }).routing.apply(wish);
  s.wish.set(hostId, json);
  s.state.set(hostId, { state, at: Date.now() });
  if (offPending) {
    // The router was told; what is owed is paid.
    if (hostId === LOCAL_HOST_ID) {
      await SystemSettingsModel.updateOne({ key: "system" }, { $unset: { routingOffPending: 1 } });
    } else {
      await NodeModel.updateOne({ _id: hostId }, { $unset: { routingOffPending: 1 } });
    }
  }
  return state;
}

/**
 * Sends a host its wish when it differs from the last one it took (or
 * `force`), one call at a time per host. With `check` (the minute's look of
 * event-listener), a host whose wish did not change is asked for its router's
 * state, and sent the whole wish again when its router does not run. Null:
 * nothing was sent (no domain, a node that is offline or whose runner is too
 * old for routing).
 */
export function syncRoutes(
  hostId: string,
  options: { force?: boolean; check?: boolean } = {},
): Promise<RoutingState | null> {
  const s = sent();
  const run = (s.chain.get(hostId) ?? Promise.resolve())
    .catch(() => {})
    .then(() => sendWish(hostId, options.force === true, options.check === true));
  s.chain.set(hostId, run);
  void run.then(
    () => undefined,
    () => undefined,
  ).then(() => {
    if (s.chain.get(hostId) === run) s.chain.delete(hostId);
  });
  return run;
}

/** The host's answer to its last wish, for the pages. */
export function lastRoutingState(hostId: string): { state: RoutingState; at: number } | null {
  return sent().state.get(hostId) ?? null;
}

/** Forgets what a host was sent (the answer stays): it is sent again. */
export function forgetRoutes(hostId?: string): void {
  if (hostId) sent().wish.delete(hostId);
  else sent().wish.clear();
}

/** Keeps a state the host answered outside a wish (a status ask, a restart), for the pages. */
export function rememberRoutingState(hostId: string, state: RoutingState): void {
  sent().state.set(hostId, { state, at: Date.now() });
}
