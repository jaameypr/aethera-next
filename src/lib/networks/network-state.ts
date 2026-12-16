import "server-only";

import { HostError } from "@/host/errors";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel } from "@/lib/db/models/network";
import { NodeModel } from "@/lib/db/models/node";
import { onNodeConnected } from "@/lib/nodes/presence";
import { canonicalId } from "./ids";
import { listNodesOfNetwork } from "./network-nodes";
import { isLocal, lastHeardOf, NOTHING_KNOWN, readNetwork, type Known } from "./network-state-read";
import { isAway, playersOnline } from "./state-facts";
import { EMPTY_NETWORK_STATE, type NetworkOverview, type NetworkServiceState, type NetworkState } from "./state-types";

/**
 * The live state of each network (#58): one feed for everyone who looks at
 * it. CloudNet does not say when something changes, so the panel asks: every
 * few seconds while someone watches, else every few minutes, so that the
 * last known state is there when a node goes away. A network is read once at
 * a time, whoever asks.
 *
 * It is kept in the panel's memory only. After a restart nothing is known
 * until the first read (`readAt` null), which comes with the first look or
 * with the first node that connects.
 */

/** After a read, while someone watches. */
export const STATE_POLL_MS = 3000;
/** After a read, while nobody does. */
export const STATE_SLOW_MS = 5 * 60_000;
/** A state this old is good enough for whoever asks for it now. */
export const STATE_FRESH_MS = 4000;
/** How long getNetworkState waits for a node, at most. */
export const STATE_WAIT_MS = 10_000;

type Listener = (state: NetworkState) => void;

interface Feed {
  listeners: Set<Listener>;
  known: Known;
  /** When the last read ended; 0 before the first. */
  readAt: number;
  /** The panel changed something in the network since the last read began. */
  changed: boolean;
  reading: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
}

declare global {
  var aetheraNetworkStates: Map<string, Feed> | undefined;
}

function feeds(): Map<string, Feed> {
  return (globalThis.aetheraNetworkStates ??= new Map());
}

function feedOf(id: string): Feed {
  let feed = feeds().get(id);
  if (!feed) {
    feed = { listeners: new Set(), known: NOTHING_KNOWN, readAt: 0, changed: false, reading: null, timer: null };
    feeds().set(id, feed);
  }
  return feed;
}

function tell(listener: Listener, state: NetworkState): void {
  try {
    listener(state);
  } catch (err) {
    console.warn("[networks] A listener of a network's state failed:", err);
  }
}

/** Sets when the feed is read next, by whether someone watches; lets go of a network nobody watches that has no node. */
function plan(id: string, feed: Feed): void {
  if (feed.timer) clearTimeout(feed.timer);
  feed.timer = null;
  // Let go of meanwhile, or the end of the read under way plans the next.
  if (feeds().get(id) !== feed || feed.reading) return;
  const watched = feed.listeners.size > 0;
  if (!watched && feed.known.state.nodes.length === 0) {
    feeds().delete(id);
    return;
  }
  feed.timer = setTimeout(() => void read(id, feed), !watched ? STATE_SLOW_MS : feed.changed ? 0 : STATE_POLL_MS);
  feed.timer.unref?.();
}

/** Reads the network now, or waits for the read under way. Never throws. */
function read(id: string, feed: Feed): Promise<void> {
  feed.reading ??= (async () => {
    if (feed.timer) clearTimeout(feed.timer);
    feed.timer = null;
    feed.changed = false;
    try {
      feed.known = await readNetwork(id, feed.known);
    } catch (err) {
      console.warn("[networks] A network's state could not be read:", err);
      feed.known = { ...feed.known, state: { ...feed.known.state, stale: true, problem: "FAILED" } };
    }
    feed.readAt = Date.now();
    feed.reading = null;
    for (const listener of [...feed.listeners]) tell(listener, feed.known.state);
    plan(id, feed);
  })();
  return feed.reading;
}

const isFresh = (feed: Feed) => !feed.changed && Date.now() - feed.readAt < STATE_FRESH_MS;

/** A read that began after the last change: the one under way may have begun before it. */
async function readNew(id: string, feed: Feed): Promise<void> {
  await read(id, feed);
  if (feed.changed) await read(id, feed);
}

/**
 * The panel changed something in this network: what is known is no answer to
 * whoever looks next, however new, and who watches it is told at once. Where
 * nobody ever looked there is nothing to do.
 */
export function networkChanged(networkId: string): void {
  const id = canonicalId(networkId);
  const feed = id && feeds().get(id);
  if (!feed) return;
  feed.changed = true;
  if (feed.listeners.size > 0) plan(id, feed);
}

/**
 * The newest state of a network: as it is known if that is a few seconds old
 * at most, else read now. A CloudNet that takes too long is not waited for:
 * then it is the last known one, with the problem TIMEOUT. That alone does
 * not make it `stale`: while CloudNet stops a service it answers nothing.
 */
export async function getNetworkState(networkId: string): Promise<NetworkState> {
  const id = canonicalId(networkId);
  if (!id) return EMPTY_NETWORK_STATE;
  const feed = feedOf(id);
  if (isFresh(feed)) return feed.known.state;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), STATE_WAIT_MS);
  });
  const tooLate = await Promise.race([readNew(id, feed), late]);
  clearTimeout(timer);
  return tooLate ? { ...feed.known.state, problem: "TIMEOUT" } : feed.known.state;
}

/**
 * Watches a network until the answered function is called. The listener gets
 * the state as it is known at once, if it is, and then each one that is read.
 */
export function watchNetworkState(networkId: string, listener: (state: NetworkState) => void): () => void {
  const id = canonicalId(networkId);
  if (!id) return () => {};
  const feed = feedOf(id);
  // Its own entry, should one listener be given twice.
  const own: Listener = (state) => listener(state);
  feed.listeners.add(own);
  if (feed.readAt > 0) tell(own, feed.known.state);
  if (isFresh(feed)) plan(id, feed);
  else void read(id, feed);
  return () => {
    if (feed.listeners.delete(own) && feed.listeners.size === 0) plan(id, feed);
  };
}

/**
 * The service of this network with this name, and the connected node to ask
 * about it: the one it runs on, or, while that one is away, another of its
 * cluster (which has none of its files). null: there is no such service.
 * While that cannot be known (no node is connected, CloudNet does not
 * answer, or its node is away and the others list it no more), it throws
 * HOST_UNREACHABLE.
 */
export async function serviceOf(
  networkId: string,
  name: string,
): Promise<{ service: NetworkServiceState; nodeId: string } | null> {
  const state = await getNetworkState(networkId);
  const service = state.services.find((one) => one.name === name);
  const connected = state.nodes.filter((node) => node.connected);
  if (!service && !state.stale && state.problem !== "TIMEOUT") return null;
  if (!service || connected.length === 0) {
    throw new HostError("HOST_UNREACHABLE", "No node of this network can say right now which services there are");
  }
  if (service.old) throw new HostError("HOST_UNREACHABLE", "The node of this service is away: nobody can say what it does");
  const there = connected.filter((node) => node.cloudnetAlive !== false);
  return { service, nodeId: (there.find((node) => node.id === service.nodeId) ?? there[0] ?? connected[0]).id };
}

/**
 * Reads a network as soon as one of its nodes connects, whether someone
 * looks or not: so there is a last known state when the node goes away
 * again. Called once, when the panel starts.
 */
export function followNetworkNodes(): () => void {
  return onNodeConnected(
    async (nodeId) => {
      await connectDB();
      const node = await NodeModel.findById(nodeId).select("network").lean<{ network?: { toString(): string } }>();
      if (!node?.network) return;
      const id = node.network.toString();
      await read(id, feedOf(id));
    },
    { roles: ["cloudnet"] },
  );
}

/**
 * Every network with its nodes and whether their runners are connected, by
 * name. It asks for no right: only for who holds the global nodes.manage.
 * That is no right to a network itself, so of what is in one there is only
 * how much, as it was last known: no node is asked for it.
 */
export async function getNetworksOverview(): Promise<NetworkOverview[]> {
  await connectDB();
  const networks = await NetworkModel.find()
    .select("_id key name")
    .collation({ locale: "en", strength: 2 })
    .sort({ name: 1, key: 1 })
    .lean<{ _id: { toString(): string }; key: string; name: string }[]>();
  return Promise.all(
    networks.map(async ({ _id, key, name }) => {
      const id = _id.toString();
      const rows = (await listNodesOfNetwork(id)).filter((node) => node.state !== "revoked");
      const heard = await lastHeardOf(rows.filter((node) => !node.online).map((node) => node.id));
      const state = feeds().get(id)?.known.state;
      const known = state && state.readAt !== null ? state : null;
      return {
        id,
        key,
        name,
        players: known && playersOnline(known),
        old: known?.stale ?? false,
        nodes: rows.map((node) => {
          const cloudnetAlive = known?.nodes.find((one) => one.id === node.id)?.cloudnetAlive ?? null;
          return {
            id: node.id,
            name: node.name,
            connected: node.online,
            disconnectedSince: node.online ? null : (heard.get(node.id) ?? null),
            cloudnetAlive,
            local: isLocal(node),
            services: known && known.services.filter((service) => service.nodeId === node.id).length,
            old: known !== null && (known.stale || isAway({ connected: node.online, cloudnetAlive })),
          };
        }),
      };
    }),
  );
}

/** Nothing more is asked, told or kept of a network that was deleted. */
export function letGoOfNetworkState(networkId: string): void {
  const id = canonicalId(networkId);
  const feed = id ? feeds().get(id) : undefined;
  if (!id || !feed) return;
  if (feed.timer) clearTimeout(feed.timer);
  feed.timer = null;
  feed.listeners.clear();
  feeds().delete(id);
}

/** For tests: nobody watches anything, and nothing is known. */
export function forgetNetworkStates(): void {
  for (const feed of feeds().values()) {
    if (feed.timer) clearTimeout(feed.timer);
    feed.timer = null;
    feed.listeners.clear();
  }
  feeds().clear();
}
