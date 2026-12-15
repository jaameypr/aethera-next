import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { HttpError } from "@/lib/api/errors";
import { networkLogKey } from "@/lib/constants/nodes";
import { LOCAL_HOST_ID, localHostOff } from "@/lib/hosts";
import { cloudnetHostMetrics } from "@/lib/nodes/cloudnet.service";
import { localNode, type LocalNode } from "@/lib/nodes/local-node";
import { playersDomainOf, syncRoutes } from "@/lib/routing/routes-sync";
import { routerView } from "@/lib/routing/routing.service";
import { assertRouteNameFree, holdRouteName, parseRouteName } from "@/lib/routing/server-routing.service";
import { withServerNamesLock } from "@/lib/services/server-folders.service";
import { PUBLIC_ADDRESS_NAME, type WallsState } from "@/host/protocol/cloudnet";
import { routeHostname } from "@/host/rules/routing";
import type { RouteReason } from "@/host/types";
import { objectIdOf } from "./ids";
import { assertStillHolding, whileHolding, type NetworkAccess } from "./network-access";
import { changeWithEntry } from "./network-log";

/**
 * A hostname for the CloudNet network whose node runs on the panel's own
 * machine (#64): the panel's router, which has 25565 there, passes it on to
 * the proxy. So players of the servers and of CloudNet share one open port.
 *
 * The name is one of that machine's, beside its servers': taken under the
 * same lock, refused when one of them has it or it is held for a project, and
 * held for the network once it gives it up. The port is the node's own, never
 * one a user says.
 */

export interface LocalRouteView {
  /** Why no hostname can be given: the panel's machine routes for no domain, or runs no servers of its own. */
  reason: "no-domain" | "host-off" | null;
  /** The players' domain the name goes under. */
  domain: string | null;
  name: string | null;
  hostname: string | null;
  proxyProtocol: boolean;
  /** Whether the router has it; null when that is not known, or there is no name. */
  live: boolean | null;
  /** Why the router does not have it. */
  why: RouteReason | null;
}

/** What the node may use on the panel's machine, and what makes its proxy listen for the router: for who manages nodes. */
export interface LocalNodeSetup {
  proxyPort: number;
  servicePorts: readonly [number, number];
  memoryMaxMb: number;
  commands: string[];
  /** Whether the rules that keep CloudNet away from the panel are in place, as the node says; null: it does not say now. */
  walls: WallsState | null;
}

/**
 * For CloudNet's console, with "Proxy" in the place of the proxy task's name.
 * On this node the name for a proxy's address stands for Docker's bridge, by
 * which the router reaches this machine.
 */
export function proxyCommands(port: number): string[] {
  return [`tasks task Proxy set startPort ${port}`, `tasks task Proxy set hostAddress ${PUBLIC_ADDRESS_NAME}`];
}

/** The node on the panel's machine, when it is this network's. */
async function nodeHere(networkId: string): Promise<LocalNode | null> {
  const node = await localNode();
  return node?.live && node.networkId === networkId ? node : null;
}

/** How long a page waits for the node's word on its rules. */
const WALLS_WAIT_MS = 5_000;

async function wallsOf(nodeId: string): Promise<WallsState | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(resolve, WALLS_WAIT_MS, null)));
  const said = cloudnetHostMetrics(nodeId).then(
    (metrics) => metrics.walls ?? null,
    () => null,
  );
  return Promise.race([said, late]).finally(() => clearTimeout(timer));
}

function noNodeHere(): HttpError {
  return new HttpError(404, "This network has no node on the panel's machine", "NO_LOCAL_NODE");
}

/** The network's hostname and, with `withSetup`, the node it is for; null for a network with no node on the panel's machine. */
export async function localRouteOf(
  access: Pick<NetworkAccess, "id">,
  withSetup: boolean,
): Promise<{ route: LocalRouteView; setup: LocalNodeSetup | null } | null> {
  const node = await nodeHere(access.id);
  if (!node) return null;
  const { proxyPort, servicePorts, memoryMaxMb } = node;
  const setup = withSetup ? { proxyPort, servicePorts, memoryMaxMb, commands: proxyCommands(proxyPort), walls: await wallsOf(node.id) } : null;
  const stored = (await NetworkModel.findById(access.id).select("localRoute").lean<Pick<INetwork, "localRoute">>())?.localRoute;
  const name = stored?.name ?? null;
  const proxyProtocol = stored?.proxyProtocol === true;
  if (localHostOff()) {
    return { route: { reason: "host-off", domain: null, name, hostname: null, proxyProtocol, live: null, why: null }, setup };
  }
  const { domain, state } = await routerView(LOCAL_HOST_ID);
  if (!domain) return { route: { reason: "no-domain", domain: null, name, hostname: null, proxyProtocol, live: null, why: null }, setup };
  // As the router was last told it; a change that has not reached it yet is not known.
  const told = name === null ? undefined : state?.routes.find((one) => one.name === name);
  return {
    route: {
      reason: null,
      domain,
      name,
      hostname: name === null ? null : routeHostname(name, domain),
      proxyProtocol,
      live: told ? told.live && state?.router === "running" : null,
      why: told?.reason ?? null,
    },
    setup,
  };
}

/** Sends the panel's machine its routes; a failure is logged, the change stays (the minute's look sends them again). */
async function sendRoutes(): Promise<void> {
  await syncRoutes(LOCAL_HOST_ID, { force: true }).catch((err) =>
    console.warn("[networks] Sending the routes to the panel's machine failed:", err),
  );
}

/**
 * Gives the network a hostname on the panel's router, changes it, or (null)
 * takes it away. 404 for a network with no node on the panel's machine.
 */
export async function setLocalRoute(
  access: Pick<NetworkAccess, "id">,
  actorId: string,
  value: { name?: unknown; proxyProtocol?: unknown } | null,
): Promise<void> {
  const name = value === null ? null : parseRouteName(value.name);
  if (value !== null && value.proxyProtocol !== undefined && typeof value.proxyProtocol !== "boolean") {
    throw new HttpError(400, "proxyProtocol is true or false", "BAD_PROXY_PROTOCOL");
  }
  const proxyProtocol = value?.proxyProtocol === true;
  const actor = objectIdOf(actorId);
  if (!actor) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  await connectDB();
  const holder = networkLogKey(access.id);

  const changed = await withServerNamesLock(LOCAL_HOST_ID, async () => {
    await assertStillHolding(access.id, actorId, "network.settings");
    if (!(await nodeHere(access.id))) throw noNodeHere();
    const before = await NetworkModel.findById(access.id).select("name key localRoute").lean<Pick<INetwork, "name" | "key" | "localRoute">>();
    if (!before) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
    const old = before.localRoute ?? null;
    if (name === null ? old === null : old?.name === name && old.proxyProtocol === proxyProtocol) return false;
    if (name !== null) {
      if (localHostOff()) throw new HttpError(409, "The panel's machine runs no servers of its own, so no router", "LOCAL_HOST_OFF");
      if (!(await playersDomainOf(LOCAL_HOST_ID))) {
        throw new HttpError(409, "The panel's machine has no players' domain, so nothing there is reached by name", "ROUTING_OFF");
      }
      await assertRouteNameFree(LOCAL_HOST_ID, name, undefined, holder);
    }
    // The name it gives up stays the network's for the hold time.
    if (old && old.name !== name) await holdRouteName(LOCAL_HOST_ID, old.name, holder);
    const done = await changeWithEntry(
      access.id,
      "NETWORK_ROUTE_CHANGED",
      actorId,
      {
        networkId: access.id,
        networkKey: before.key,
        networkName: before.name,
        from: old?.name ?? null,
        to: name,
        ...(name !== null ? { proxyProtocol } : {}),
      },
      async () => {
        const res = await NetworkModel.updateOne(
          { _id: access.id, ...whileHolding(actor, "network.settings") },
          name === null ? { $unset: { localRoute: 1 } } : { $set: { localRoute: { name, proxyProtocol } } },
          { runValidators: true },
        );
        return res.modifiedCount === 1;
      },
    );
    if (!done) {
      await assertStillHolding(access.id, actorId, "network.settings");
      throw new HttpError(409, "The network was changed meanwhile: load it again", "NETWORK_CHANGED");
    }
    return true;
  });
  if (changed) await sendRoutes();
}

/** Takes the hostname of a network away whose node on the panel's machine is gone (revoked): nothing is behind it any more. */
export async function dropLocalRoute(networkId: string): Promise<void> {
  const dropped = await withServerNamesLock(LOCAL_HOST_ID, async () => {
    const network = await NetworkModel.findById(networkId).select("localRoute").lean<Pick<INetwork, "localRoute">>();
    if (!network?.localRoute) return false;
    await holdRouteName(LOCAL_HOST_ID, network.localRoute.name, networkLogKey(networkId));
    await NetworkModel.updateOne({ _id: networkId }, { $unset: { localRoute: 1 } });
    return true;
  });
  if (dropped) await sendRoutes();
}
