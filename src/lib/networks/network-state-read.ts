import "server-only";

import { isHostError } from "@/host/errors";
import type { HostMetrics } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { cloudnetHostMetrics, cloudnetRest } from "@/lib/nodes/cloudnet.service";
import { cloudnetIdentity, CloudnetAnswerError, readJson } from "./cloudnet-client";
import {
  bridgeSpeaks,
  byName,
  parseClusterNodes,
  parsePlayers,
  parseServices,
  parseTasks,
  PLAYERS_MAX,
  type SaidNode,
} from "./cloudnet-parse";
import { listNodesOfNetwork, type NetworkNodeRow } from "./network-nodes";
import { rememberStaticServices, unlistedOf } from "./service-memory";
import {
  EMPTY_NETWORK_STATE,
  type NetworkNodeState,
  type NetworkPlayerState,
  type NetworkState,
  type NetworkTaskState,
} from "./state-types";

/**
 * One read of a network's live state (#58): what CloudNet says now, laid
 * over what was known before. network-state.ts decides when, and keeps it.
 *
 * In a cluster any node answers for all of it. The connected nodes are asked
 * one after the other for the services, the one that answered last time
 * first, until one answers; that one is asked for the rest. A part that
 * fails keeps what was known of it and is named in `problem`; when no node
 * answers, everything stays as it was known, and is `stale`.
 *
 * CloudNet's REST API works on one thread: while it stops a service, every
 * other question waits for seconds, the users' own included. So it is asked
 * one question after the other, and few of them: the services and players
 * each time, what seldom changes now and then.
 */

/** What a read leaves for the next. */
export interface Known {
  state: NetworkState;
  /** The node that answered last. */
  answered: string | null;
  /** When the tasks and the cluster are read again (milliseconds since 1970). */
  seldomDue: number;
  /** When the players are. */
  playersDue: number;
}

export const NOTHING_KNOWN: Known = Object.freeze({ state: EMPTY_NETWORK_STATE, answered: null, seldomDue: 0, playersDue: 0 });

/** Between two reads of the tasks, the cluster's nodes, and whether the Bridge module is there after all. */
export const SELDOM_MS = 30_000;

/** The most players module-rest gives at once. */
const PLAYERS_PAGE = 25;
/**
 * The players come in pages, an order to the node each. So that a full
 * network does not keep its node busy with them, they are read again only
 * after this long for each page it took.
 */
export const PLAYERS_PAGE_PAUSE_MS = 1000;

/** The code a failed read is told by (error-text.ts), never its text. */
function problemOf(err: unknown): string {
  // A pair this panel asks for and the node's runner does not take: it is older than the panel.
  if (isHostError(err)) return err.code === "PATH_REFUSED" ? "RUNNER_TOO_OLD" : err.code;
  if (err instanceof HttpError && err.code) return err.code;
  // A node that is not active any more has no code of its own.
  if (err instanceof HttpError && err.statusCode === 404) return "NODE_NOT_FOUND";
  console.warn("[networks] A network's state could not be read:", err);
  return "FAILED";
}

/** Asks CloudNet on a node, and reads its answer; one without what `parse` looks for is as bad as none. */
async function ask<T>(nodeId: string, path: string, parse: (answer: unknown) => T | null): Promise<T> {
  const parsed = parse(readJson(await cloudnetRest(nodeId, { method: "GET", path, query: {} })));
  if (parsed === null) throw new CloudnetAnswerError(`CloudNet's answer to ${path} is not one this panel reads`);
  return parsed;
}

interface ReadPlayers {
  /** null without the Bridge module. */
  players: NetworkPlayerState[] | null;
  pages: number;
}

/** The players online. Their endpoint is there only while the Bridge module runs: a 404 says that it does not. */
async function readPlayers(nodeId: string): Promise<ReadPlayers> {
  const found = new Map<string, NetworkPlayerState>();
  for (let pages = 0; ; ) {
    const query = { limit: String(PLAYERS_PAGE), offset: String(pages * PLAYERS_PAGE), sort: "asc" };
    const answer = await cloudnetRest(nodeId, { method: "GET", path: "/api/v3/player/online", query });
    pages++;
    if (answer.status === 404) return { players: null, pages };
    const page = parsePlayers(readJson(answer));
    if (!page) throw new CloudnetAnswerError("CloudNet answered without any players");
    // Somebody who joins or leaves between two pages can show up on both.
    for (const player of page.players) found.set(player.uniqueId, player);
    if (page.entries < PLAYERS_PAGE || pages * PLAYERS_PAGE >= PLAYERS_MAX) {
      return { players: [...found.values()].sort((a, b) => byName(a.name, b.name)), pages };
    }
  }
}

/** When each of these nodes was last heard of, as its record says. */
export async function lastHeardOf(nodeIds: string[]): Promise<Map<string, number>> {
  if (nodeIds.length === 0) return new Map();
  await connectDB();
  const docs = await NodeModel.find({ _id: { $in: nodeIds } })
    .select("_id lastSeenAt")
    .lean<{ _id: { toString(): string }; lastSeenAt?: Date }[]>();
  return new Map(docs.flatMap((doc) => (doc.lastSeenAt ? [[doc._id.toString(), doc.lastSeenAt.getTime()]] : [])));
}

/** Resolves to what came of each; a failure is null. */
async function each<T>(nodes: NetworkNodeRow[], of: (nodeId: string) => Promise<T>): Promise<Map<string, T | null>> {
  return new Map(await Promise.all(nodes.map(async ({ id }) => [id, await of(id).catch(() => null)] as const)));
}

/** Whether the node is on the panel's own machine: force mode (#64) says it in the row. */
export function isLocal(row: NetworkNodeRow): boolean {
  return (row as { local?: unknown }).local === true;
}

function hostOf(metrics: HostMetrics): NetworkNodeState["host"] {
  return {
    cores: metrics.cores,
    load: metrics.load,
    memory: { totalBytes: metrics.memory.total, availableBytes: metrics.memory.available },
    disk: { totalBytes: metrics.disk.total, freeBytes: metrics.disk.free },
  };
}

/**
 * The state with the static services that CloudNet does not list now. Those
 * of an answer (`fresh`) are noted first: so the panel knows them once the
 * node has restarted or is gone, though nobody looked.
 */
async function withRemembered(networkId: string, state: NetworkState, fresh: boolean): Promise<NetworkState> {
  try {
    const records = await rememberStaticServices(networkId, fresh ? state.services : []);
    return { ...state, remembered: unlistedOf(records, state).map(({ name, task, nodeId }) => ({ name, task, nodeId })) };
  } catch (err) {
    console.warn("[networks] The static services of a network could not be noted:", err);
    return state;
  }
}

/**
 * Reads the network once. It throws only when the panel's own database does;
 * whatever goes wrong with a node is in the answer.
 */
export async function readNetwork(networkId: string, known: Known): Promise<Known> {
  const before = known.state;
  const rows = (await listNodesOfNetwork(networkId)).filter((node) => node.state === "active");
  if (rows.length === 0) return { ...NOTHING_KNOWN, state: { ...EMPTY_NETWORK_STATE, problem: "NO_NODE" } };

  const connected = rows
    .filter((node) => node.online)
    .sort((a, b) => Number(b.id === known.answered) - Number(a.id === known.answered));
  const heard = lastHeardOf(rows.filter((node) => !node.online).map((node) => node.id));
  // A CloudNet that is down says nothing; its machine still does.
  const hosts = each(connected, cloudnetHostMetrics);

  let answered: string | null = null;
  let said: unknown;
  let problem: string | null = connected.length === 0 ? "HOST_UNREACHABLE" : null;
  for (const node of connected) {
    try {
      said = await ask(node.id, "/api/v3/service", (answer) => (parseServices(answer, true) ? answer : null));
      answered = node.id;
      problem = null;
      break;
    } catch (err) {
      problem = problemOf(err);
    }
  }

  let tasks: NetworkTaskState[] | null = null;
  let cluster: SaidNode[] | null = null;
  let players: ReadPlayers | null = null;
  const now = Date.now();
  const seldom = now >= known.seldomDue;
  if (answered !== null) {
    const part = async <T>(reading: Promise<T>): Promise<T | null> => {
      try {
        return await reading;
      } catch (err) {
        problem ??= problemOf(err);
        return null;
      }
    };
    if (seldom) {
      tasks = await part(ask(answered, "/api/v3/task", parseTasks));
      cluster = await part(ask(answered, "/api/v3/cluster", parseClusterNodes));
    }
    if (before.bridge === false ? seldom : now >= known.playersDue) players = await part(readPlayers(answered));
  }

  // CloudNet's name of each node: the one that answered says which it is, another is asked (its answer is kept).
  const self = cluster?.find((node) => node.self)?.cloudnetNode ?? null;
  const named = (id: string) => before.nodes.find((node) => node.id === id)?.cloudnetNode ?? null;
  const names = seldom
    ? await each(connected, async (id) => (id === answered ? self : null) ?? cloudnetIdentity(id))
    : new Map<string, string | null>();
  const draining = new Map(cluster?.map((node) => [node.cloudnetNode, node.draining]));
  const [metrics, since] = [await hosts, await heard];
  const nodes = rows.map((row): NetworkNodeState => {
    const was = before.nodes.find((node) => node.id === row.id);
    const cloudnetNode = names.get(row.id) ?? named(row.id);
    const host = metrics.get(row.id);
    return {
      id: row.id,
      name: row.name,
      cloudnetNode,
      connected: row.online,
      disconnectedSince: row.online ? null : (was?.disconnectedSince ?? since.get(row.id) ?? null),
      local: isLocal(row),
      draining: (cloudnetNode !== null ? draining.get(cloudnetNode) : null) ?? was?.draining ?? false,
      cloudnetVersion: row.cloudnetVersion,
      host: host ? hostOf(host) : (was?.host ?? null),
    };
  });

  if (answered === null) {
    return { ...known, state: await withRemembered(networkId, { ...before, stale: true, problem, nodes }, false) };
  }

  const bridge = players ? players.players !== null : before.bridge;
  const nodeIds = new Map(nodes.flatMap((node) => (node.cloudnetNode !== null ? [[node.cloudnetNode, node.id]] : [])));
  const services = parseServices(said, bridge ?? bridgeSpeaks(said)) ?? [];
  const state: NetworkState = {
    readAt: Date.now(),
    stale: false,
    problem,
    bridge,
    nodes,
    tasks: tasks ?? before.tasks,
    services: services.map((service) => ({ ...service, nodeId: nodeIds.get(service.cloudnetNode) ?? null })),
    remembered: before.remembered,
    players: players ? players.players : before.players,
  };
  return {
    state: await withRemembered(networkId, state, true),
    answered,
    // A part that failed is asked for again with the next read.
    seldomDue: tasks && cluster ? now + SELDOM_MS : known.seldomDue,
    playersDue: players ? Date.now() + players.pages * PLAYERS_PAGE_PAUSE_MS : known.playersDue,
  };
}
