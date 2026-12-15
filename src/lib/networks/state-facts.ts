import type { NetworkNodeState, NetworkServiceState, NetworkState } from "./state-types";

/**
 * What every reader of a network's state (#58) takes from it in the same
 * way, so that no two pages say different things: what in it is old, and how
 * many players there are. Pure, so client components may import this file.
 */

/** Nothing live comes from this node: its runner is away, or its CloudNet is down or cut off from the others. */
export function isAway(node: Pick<NetworkNodeState, "connected" | "cloudnetAlive">): boolean {
  return !node.connected || node.cloudnetAlive === false;
}

/** The node a service runs on, if the panel knows it. */
export function nodeOf(service: Pick<NetworkServiceState, "nodeId">, state: NetworkState): NetworkNodeState | null {
  return state.nodes.find((n) => n.id === service.nodeId) ?? null;
}

/** What is shown of it is the last that was known: no node answers, its own is away, or CloudNet lists it no more since it is. */
export function isOld(service: NetworkServiceState, state: NetworkState): boolean {
  if (state.stale || service.old === true) return true;
  const node = nodeOf(service, state);
  return node !== null && isAway(node);
}

/** The players on these services; null when nobody knows. One that is only still known of (`old`) has none any more. */
export function playersOn(services: readonly Pick<NetworkServiceState, "players" | "old">[], bridge: boolean | null): number | null {
  if (bridge === false) return null;
  const known = services.filter((s) => s.players !== null && !s.old);
  if (known.length === 0) return bridge === true ? 0 : null;
  return known.reduce((sum, s) => sum + (s.players ?? 0), 0);
}

/**
 * Every player in the network: as many as are listed, or, where the list has
 * an end before all of them, as many as its proxies count. null when nobody
 * knows.
 */
export function playersOnline(state: Pick<NetworkState, "services" | "bridge" | "players" | "playersCut">): number | null {
  if (state.players && !state.playersCut) return state.players.length;
  const counted = playersOn(state.services.filter((s) => s.kind === "proxy"), state.bridge);
  return state.players ? Math.max(state.players.length, counted ?? 0) : counted;
}
