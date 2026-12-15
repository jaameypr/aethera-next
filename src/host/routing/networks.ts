import { HostError } from "../errors";
import {
  ROUTER_BRIDGE,
  ROUTER_NAME,
  ROUTER_NET,
  projectSubnet,
  routeNetworkName,
  type RoutingRange,
} from "../rules/routing";
import type { RoutingDocker, RoutingNetwork } from "./docker";

export const NO_ROOM_TEXT = "This host has no room for another project's routing network.";

const TYPE_LABEL = "aethera.type";
const PROJECT_LABEL = "aethera.project";

/** [first, last] of an IPv4 CIDR as 32-bit numbers; null for anything else (IPv6, junk). */
function ipv4Span(cidr: string): [number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((o) => o > 255) || prefix > 32) return null;
  const ip = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const size = 2 ** (32 - prefix);
  const first = Math.floor(ip / size) * size;
  return [first, first + size - 1];
}

function taken(networks: RoutingNetwork[]): [number, number][] {
  const spans: [number, number][] = [];
  for (const network of networks) {
    for (const subnet of network.subnets) {
      const span = ipv4Span(subnet);
      if (span) spans.push(span);
    }
  }
  return spans;
}

/** The `.2` of a network's first IPv4 subnet: where the router sits. */
function routerOf(network: RoutingNetwork): string | null {
  for (const subnet of network.subnets) {
    const span = ipv4Span(subnet);
    if (!span) continue;
    const n = span[0] + 2;
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
  }
  return null;
}

/** A project network of Aethera's: its labels, under the name of the project they name (so never aethera-net). */
function isRouteNet(network: RoutingNetwork): boolean {
  const project = network.labels[PROJECT_LABEL];
  return network.labels[TYPE_LABEL] === "route-net" && !!project && network.name === routeNetworkName(project);
}

const notOurs = (name: string, then: string) =>
  new HostError("REFUSED", `A network named ${name} is not Aethera's: remove or rename it, then ${then}`);

/** The network the router and the routing helpers share; Docker picks its range. One of that name without Aethera's label is refused. */
export async function ensureRouterNetwork(docker: RoutingDocker): Promise<void> {
  const existing = (await docker.listNetworks()).find((n) => n.name === ROUTER_NET);
  if (existing) {
    if (existing.labels[TYPE_LABEL] !== "router-net") throw notOurs(ROUTER_NET, "apply the routing again");
    return;
  }
  await docker.createNetwork({ name: ROUTER_NET, labels: { [TYPE_LABEL]: "router-net" }, bridge: ROUTER_BRIDGE });
}

/** Reuses the project's network, or makes it from the lowest /24 of the range that no network uses. */
export async function ensureProjectNetwork(
  docker: RoutingDocker,
  projectKey: string,
  range: RoutingRange,
): Promise<{ name: string; router: string }> {
  const name = routeNetworkName(projectKey);
  const networks = await docker.listNetworks();
  const labels = { [TYPE_LABEL]: "route-net", [PROJECT_LABEL]: projectKey };
  const existing = networks.find((n) => n.name === name);
  if (existing) {
    if (existing.labels[TYPE_LABEL] !== labels[TYPE_LABEL] || existing.labels[PROJECT_LABEL] !== projectKey) {
      throw notOurs(name, "deploy the server again");
    }
    const router = routerOf(existing);
    if (router === null) {
      throw new HostError(
        "REFUSED",
        `Aethera's network ${name} has no IPv4 range for the router: remove it, then deploy the server again`,
      );
    }
    return { name, router };
  }

  const used = taken(networks);
  for (let index = 0; ; index++) {
    const wanted = projectSubnet(range, index);
    if (!wanted) throw new HostError("REFUSED", NO_ROOM_TEXT);
    const span = ipv4Span(wanted.subnet)!;
    if (used.some(([first, last]) => first <= span[1] && span[0] <= last)) continue;
    try {
      await docker.createNetwork({
        name,
        labels,
        subnet: wanted.subnet,
        gateway: wanted.gateway,
        ipRange: wanted.ipRange,
      });
    } catch (err) {
      if (String((err as Error | null)?.message ?? err).includes("Pool overlaps")) continue;
      throw err;
    }
    return { name, router: wanted.router };
  }
}

/** The router's address on the project's network; null when there is none of Aethera's. */
export async function routerAddressOn(docker: RoutingDocker, projectKey: string): Promise<string | null> {
  const name = routeNetworkName(projectKey);
  const network = (await docker.listNetworks()).find((n) => n.name === name);
  if (!network || !isRouteNet(network)) return null;
  return routerOf(network);
}

/** Every project network of Aethera's, with the router's address on it. */
export async function projectNetworks(docker: RoutingDocker): Promise<{ name: string; router: string }[]> {
  const out: { name: string; router: string }[] = [];
  for (const network of await docker.listNetworks()) {
    if (!isRouteNet(network)) continue;
    const router = routerOf(network);
    if (router) out.push({ name: network.name, router });
  }
  return out;
}

/** Removes the project networks that hold nothing but the router; returns their names. */
export async function cleanUpProjectNetworks(docker: RoutingDocker): Promise<string[]> {
  const removed: string[] = [];
  for (const network of await docker.listNetworks()) {
    if (!isRouteNet(network)) continue;
    const on = await docker.containersOn(network.name);
    if (on.some((name) => name !== ROUTER_NAME)) continue;
    if (on.includes(ROUTER_NAME)) {
      try {
        await docker.disconnect(network.name, ROUTER_NAME);
      } catch (err) {
        if (!String((err as Error | null)?.message ?? err).includes("is not connected")) throw err;
      }
    }
    await docker.removeNetwork(network.name);
    removed.push(network.name);
  }
  return removed;
}
