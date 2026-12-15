import "server-only";

import { isHostError } from "@/host/errors";
import type { HostMetrics } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { cloudnetHostMetrics, cloudnetRest } from "@/lib/nodes/cloudnet.service";
import { cloudnetIdentity, CloudnetAnswerError, readJson } from "./cloudnet-client";
import { bridgeSpeaks, byName, parsePlayers, parseServices, parseTasks, PLAYERS_MAX, SERVICES_MAX } from "./cloudnet-parse";
import { clusterSeenBy, lastWordsOf, LIVE, silentSince, type LastWords, type SeenNode } from "./cluster-cloudnet";
import { clusterNodesOf, isMember, type ClusterNode } from "./cluster-nodes";
import { caughtUp, linksOf, speakerOf, type Told } from "./cluster-whole";
import { listNodesOfNetwork, type NetworkNodeRow } from "./network-nodes";
import { rememberStaticServices, unlistedOf } from "./service-memory";
import {
  EMPTY_NETWORK_STATE,
  type NetworkNodeState,
  type NetworkPlayerState,
  type NetworkServiceState,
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
 * The one that answers lists only the services of the nodes it is connected
 * to. Those of a node that is away from it stay as they were last known
 * (`old`), until that node is back or removed, or another one has them.
 *
 * It is a node of the cluster, not one that is still on its own beside it.
 * When it hears from too few of the others, it may be the one that is cut
 * off: then they are asked as well, and the side that the cluster goes on
 * with (cluster-whole.ts) speaks for the network, as on its Nodes tab.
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
  /** When the tasks are read again (milliseconds since 1970). */
  seldomDue: number;
  /** When the cluster's nodes are. */
  clusterDue: number;
  /** By the node that was asked: its look at the others that the next is held against. */
  looks: ReadonlyMap<string, Look>;
  /** What the cluster's nodes said of each other at the last look, and which nodes that were. */
  told: readonly Told[];
  of: string;
  /** When the players are. */
  playersDue: number;
}

interface Look {
  at: number;
  words: LastWords;
}

export const NOTHING_KNOWN: Known = Object.freeze({
  state: EMPTY_NETWORK_STATE,
  answered: null,
  seldomDue: 0,
  clusterDue: 0,
  looks: new Map(),
  told: [],
  of: "",
  playersDue: 0,
});

/** Between two reads of the tasks, of the one node of a network, and of whether the Bridge module is there after all. */
export const SELDOM_MS = 30_000;
/** Between two looks at the nodes of a cluster: one that is cut off is found out by the second look after that. */
export const CLUSTER_MS = 10_000;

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
  /** It stopped before the last page. */
  cut: boolean;
  pages: number;
}

/** The players online. Their endpoint is there only while the Bridge module runs: a 404 says that it does not. */
async function readPlayers(nodeId: string): Promise<ReadPlayers> {
  const found = new Map<string, NetworkPlayerState>();
  for (let pages = 0; ; ) {
    const query = { limit: String(PLAYERS_PAGE), offset: String(pages * PLAYERS_PAGE), sort: "asc" };
    const answer = await cloudnetRest(nodeId, { method: "GET", path: "/api/v3/player/online", query });
    pages++;
    if (answer.status === 404) return { players: null, cut: false, pages };
    const page = parsePlayers(readJson(answer));
    if (!page) throw new CloudnetAnswerError("CloudNet answered without any players");
    // Somebody who joins or leaves between two pages can show up on both.
    for (const player of page.players) found.set(player.uniqueId, player);
    const cut = page.entries >= PLAYERS_PAGE && pages * PLAYERS_PAGE >= PLAYERS_MAX;
    if (cut || page.entries < PLAYERS_PAGE) {
      return { players: [...found.values()].sort((a, b) => byName(a.name, b.name)), cut, pages };
    }
  }
}

/**
 * Which of the cluster's nodes are there, by their CloudNet ids, as the one
 * that answered says: connected to it, and heard from since the look before
 * this one (silentSince). One that was silent stays so until it is heard
 * from, also when the two looks are too close to tell.
 */
function aliveIn(seen: readonly SeenNode[], look: Look | undefined, was: (cloudnetNode: string) => boolean | null, now: number): Map<string, boolean> {
  const tells = look !== undefined && now - look.at >= LIVE.looks * LIVE.waitMs;
  const silent = new Set(silentSince(look?.words ?? new Map(), seen));
  return new Map(
    seen.map((one) => [one.cloudnetId, one.self || (one.ready && !(silent.has(one) && (tells || was(one.cloudnetId) === false)))]),
  );
}

/** Held against a look that is old enough to tell; a later one would never be, if each took its place. */
function lookAfter(look: Look | undefined, seen: readonly SeenNode[], now: number): Look {
  return look && now - look.at < LIVE.looks * LIVE.waitMs ? look : { at: now, words: lastWordsOf(seen) };
}

/**
 * Who is asked first: a node of the cluster, the one that answered last
 * before the others, and one that is leaving after them. While there is no
 * cluster it is the node that was there first, as its CloudNet is the one
 * the others are going to join.
 */
function inTurn(online: NetworkNodeRow[], places: readonly ClusterNode[], answered: string | null): NetworkNodeRow[] {
  const turn = ({ id }: NetworkNodeRow) => {
    const at = places.findIndex((node) => node.id === id);
    const place = places[at]?.cluster?.state;
    return place === "member" ? (id === answered ? -2 : -1) : place === "leaving" ? 0 : 1 + at;
  };
  return [...online].sort((a, b) => turn(a) - turn(b));
}

/** The CloudNet nodes that have a service in this list. */
const homesOf = (services: readonly Pick<NetworkServiceState, "cloudnetNode" | "old">[]) =>
  new Set(services.flatMap((service) => (service.old ? [] : [service.cloudnetNode])));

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

  const places = rows.length > 1 ? (await clusterNodesOf(networkId)).filter((node) => node.state === "active") : [];
  const members = places.filter(isMember);
  const of = members.map((node) => node.id).join();
  const connected = inTurn(rows.filter((node) => node.online), places, known.answered);
  const heard = lastHeardOf(rows.filter((node) => !node.online).map((node) => node.id));
  // A CloudNet that is down says nothing; its machine still does.
  const hosts = each(connected, cloudnetHostMetrics);

  let answered: string | null = null;
  let said: unknown;
  let problem: string | null = connected.length === 0 ? "HOST_UNREACHABLE" : null;
  /** Those whose runner says that its CloudNet does not answer. */
  const down = new Set<string>();
  const servicesSaidBy = (nodeId: string) => ask(nodeId, "/api/v3/service", (answer) => (parseServices(answer, true) ? answer : null));
  for (const node of connected) {
    try {
      said = await servicesSaidBy(node.id);
      answered = node.id;
      problem = null;
      break;
    } catch (err) {
      problem = problemOf(err);
      if (problem === "CLOUDNET_UNREACHABLE") down.add(node.id);
    }
  }

  let tasks: NetworkTaskState[] | null = null;
  let seen: SeenNode[] | null = null;
  let told = known.told;
  const looks = new Map(known.looks);
  let players: ReadPlayers | null = null;
  const now = Date.now();
  const seldom = now >= known.seldomDue;
  /** The CloudNet nodes that had services in the last answer and have none in this one. */
  let emptied = new Set<string>();
  const emptiedNow = () => {
    const homes = homesOf(parseServices(said, true) ?? []);
    return new Set([...homesOf(before.services)].filter((name) => !homes.has(name)));
  };
  const wasAlive = (name: string) => before.nodes.find((node) => node.cloudnetNode === name)?.cloudnetAlive ?? null;
  /** What a node said of the others just now, `ready` only for those it hears from. */
  const judged = (by: string, nodes: SeenNode[]): SeenNode[] => {
    const last = known.told.find((one) => one.id === by)?.seen;
    const alive = aliveIn(nodes, looks.get(by), (name) => (by === known.answered ? wasAlive(name) : (last?.find((one) => one.cloudnetId === name)?.ready ?? null)), now);
    looks.set(by, lookAfter(looks.get(by), nodes, now));
    return nodes.map((one) => ({ ...one, ready: alive.get(one.cloudnetId) === true, silent: one.ready && !alive.get(one.cloudnetId) }));
  };
  if (answered !== null) {
    const part = async <T>(reading: Promise<T>): Promise<T | null> => {
      try {
        return await reading;
      } catch (err) {
        problem ??= problemOf(err);
        return null;
      }
    };
    emptied = emptiedNow();
    // A node whose services are all gone at once may be gone itself: that is asked at once.
    if (now >= known.clusterDue || of !== known.of || (rows.length > 1 && (emptied.size > 0 || down.size > 0))) {
      const nodes = await part(clusterSeenBy(answered));
      seen = nodes && judged(answered, nodes);
    }
    if (seen) {
      const first = answered;
      const views = new Map<string, SeenNode[] | null>([[first, seen]]);
      const silent = members.filter(({ id, cluster }) => id !== first && !seen!.some((one) => one.ready && one.cloudnetId === cluster!.cloudnetId));
      // One that most of them hear from needs no second opinion; of two it misses, only they know whether they have each other.
      if (silent.length > 1 || (silent.length === 1 && members.length < 3)) {
        const others = connected.filter(({ id }) => id !== first && !down.has(id) && members.some((node) => node.id === id));
        for (const [id, nodes] of await each(others, clusterSeenBy)) views.set(id, nodes && judged(id, nodes));
      }
      told = caughtUp(members.map(({ id, cluster }) => ({ id, cloudnetId: cluster!.cloudnetId ?? null, seen: views.get(id) ?? null })));
      seen = told.find(({ id }) => id === first)?.seen ?? seen;
      const speaker = speakerOf(told, first);
      const theirs = speaker === null || speaker === first ? null : await part(servicesSaidBy(speaker));
      if (theirs !== null) {
        answered = speaker!;
        said = theirs;
        seen = told.find(({ id }) => id === speaker)!.seen!;
        emptied = emptiedNow();
      }
    }
    if (seldom) tasks = await part(ask(answered, "/api/v3/task", parseTasks));
    if (before.bridge === false ? seldom : now >= known.playersDue) players = await part(readPlayers(answered));
  }

  // CloudNet's name of each node: the one that answered says which it is, another is asked (its answer is kept).
  const self = seen?.find((node) => node.self)?.cloudnetId ?? null;
  const named = (id: string) => before.nodes.find((node) => node.id === id)?.cloudnetNode ?? null;
  const names = seldom
    ? await each(connected, async (id) => (id === answered ? self : null) ?? cloudnetIdentity(id))
    : new Map<string, string | null>();
  const draining = new Map(seen?.map((node) => [node.cloudnetId, node.snapshotAt === null && !node.ready ? null : node.draining]));
  const alive = seen && new Map(seen.map((node) => [node.cloudnetId, node.ready]));
  const aliveOf = (id: string, name: string | null): boolean | null => {
    if (id === answered) return true;
    if (name !== null && alive) return alive.get(name) ?? (down.has(id) ? false : null);
    if (down.has(id)) return false;
    // Its services are gone, and nobody could say where it is.
    return name === null || emptied.has(name) ? null : wasAlive(name);
  };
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
      cloudnetAlive: aliveOf(row.id, cloudnetNode),
      local: isLocal(row),
      draining: (cloudnetNode !== null ? draining.get(cloudnetNode) : null) ?? was?.draining ?? false,
      cloudnetVersion: row.cloudnetVersion,
      host: host ? hostOf(host) : (was?.host ?? null),
    };
  });

  if (answered === null) {
    // A node that was removed takes its services along, though nobody can say so now.
    const services = before.services.filter((service) => service.nodeId === null || rows.some((row) => row.id === service.nodeId));
    return { ...known, state: await withRemembered(networkId, { ...before, stale: true, problem, nodes, links: linksOf(places, []), services }, false) };
  }

  const bridge = players ? players.players !== null : before.bridge;
  const nodeIds = new Map(nodes.flatMap((node) => (node.cloudnetNode !== null ? [[node.cloudnetNode, node.id]] : [])));
  const services = (parseServices(said, bridge ?? bridgeSpeaks(said)) ?? []).map(
    (service): NetworkServiceState => ({ ...service, nodeId: nodeIds.get(service.cloudnetNode) ?? null }),
  );
  const state: NetworkState = {
    readAt: Date.now(),
    stale: false,
    problem,
    bridge,
    nodes,
    links: linksOf(places, told),
    tasks: tasks ?? before.tasks,
    services: withLastKnown(services, before.services, nodes, seen !== null),
    remembered: before.remembered,
    players: players ? players.players : before.players,
    playersCut: players ? players.cut : before.playersCut,
  };
  return {
    state: await withRemembered(networkId, state, true),
    answered,
    // A part that failed is asked for again with the next read.
    seldomDue: tasks ? now + SELDOM_MS : known.seldomDue,
    clusterDue: seen ? now + (rows.length > 1 ? CLUSTER_MS : SELDOM_MS) : known.clusterDue,
    looks,
    told,
    of: seen ? of : known.of,
    playersDue: players ? Date.now() + players.pages * PLAYERS_PAGE_PAUSE_MS : known.playersDue,
  };
}

/**
 * The services of an answer, and those of a node that is away as they were
 * last known: the others of its cluster do not list them any more. Where
 * nobody could say whether it is away (`looked` false) they wait for that. One
 * that the cluster was asked about and does not know left it: what it runs is
 * not this network's to show.
 */
function withLastKnown(
  services: NetworkServiceState[],
  before: readonly NetworkServiceState[],
  nodes: readonly NetworkNodeState[],
  looked: boolean,
): NetworkServiceState[] {
  const away = new Set(nodes.flatMap(({ id, cloudnetAlive }) => (cloudnetAlive === false || (cloudnetAlive === null && !looked) ? [id] : [])));
  const listed = new Set(services.map((service) => service.name));
  const kept = before
    .filter((service) => service.nodeId !== null && away.has(service.nodeId) && !listed.has(service.name))
    .slice(0, Math.max(0, SERVICES_MAX - services.length))
    .map((service) => ({ ...service, old: true as const }));
  return kept.length === 0 ? services : [...services, ...kept].sort((a, b) => byName(a.name, b.name));
}
