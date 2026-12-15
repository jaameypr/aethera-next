import "server-only";

import { CLOUDNET_NODE_ID, CLOUDNET_NODE_PORT, drainPath } from "@/host/protocol/cloudnet";
import { isIpv4, SERVICE_PORTS } from "@/host/protocol/cluster";
import { WIREGUARD_PORT } from "@/host/protocol/cloudnet";
import type { OrphanTask } from "@/lib/db/models/network";
import { cloudnetRest } from "@/lib/nodes/cloudnet.service";
import { cloudnetCommand, CloudnetAnswerError, readJson } from "./cloudnet-client";
import { CLUSTER_NODES_MAX, parseServices, parseTasks, SERVICES_MAX, TASKS_MAX } from "./cloudnet-parse";
import type { ServiceReach } from "./cluster-types";

/**
 * What CloudNet itself says of a cluster (#63), and what it is told of it
 * while it runs: CloudNet 4.0.0-RC17 with module-rest 0.5.1. As everywhere,
 * its answers are read tolerantly and believed in nothing.
 *
 * A node of a cluster connects to the others when its CloudNet starts, and
 * never again by itself: one that was not there then, or that was lost,
 * needs a restart on one side. `cluster add` at a running node makes it take
 * the new one in when that one starts and connects.
 *
 * The REST module's DELETE of a node is never used (the relay refuses it):
 * taking out one that is gone, it cut off one that was not.
 */

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};

/** The addresses a node says it listens at. */
function listenersOf(node: unknown): string[] {
  const list = obj(node).listeners;
  return Array.isArray(list) ? list.slice(0, 16).flatMap((one) => (typeof obj(one).host === "string" ? [obj(one).host as string] : [])) : [];
}

async function ask(nodeId: string, path: string): Promise<unknown> {
  return readJson(await cloudnetRest(nodeId, { method: "GET", path, query: {} }));
}

/** A node of the cluster, as another one (or it itself) sees it. */
export interface SeenNode {
  cloudnetId: string;
  /** The one that was asked. */
  self: boolean;
  /** Connected to the one that says so, and ready, as far as that one noticed (clusterLiveAt). */
  ready: boolean;
  /** It calls it ready, but has heard nothing new of it (silentSince). */
  silent?: boolean;
  /** The one that says so takes it for the cluster's head. */
  head: boolean;
  draining: boolean;
  listeners: string[];
  /** When it wrote the last it said of itself, and when it was started: both by its own clock. */
  snapshotAt: number | null;
  startedAt: number | null;
}

const time = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

/** The cluster's nodes as the CloudNet on `nodeId` sees them. */
export async function clusterSeenBy(nodeId: string): Promise<SeenNode[]> {
  const list = obj(await ask(nodeId, "/api/v3/cluster")).nodes;
  if (!Array.isArray(list)) throw new CloudnetAnswerError("CloudNet answered without any nodes");
  return list.slice(0, CLUSTER_NODES_MAX).flatMap((one): SeenNode[] => {
    const { node, state, head, local, nodeInfoSnapshot } = obj(one);
    const cloudnetId = obj(node).uniqueId;
    if (typeof cloudnetId !== "string" || !CLOUDNET_NODE_ID.test(cloudnetId)) return [];
    const snapshot = obj(nodeInfoSnapshot);
    return [
      {
        cloudnetId,
        self: local === true,
        ready: state === "READY",
        head: head === true,
        draining: snapshot.drain === true,
        listeners: listenersOf(node),
        snapshotAt: time(snapshot.creationTime),
        startedAt: time(snapshot.startupMillis),
      },
    ];
  });
}

/** When each node last wrote something of itself, as one look at the cluster says it: by its CloudNet id. */
export type LastWords = ReadonlyMap<string, number | null>;

export const lastWordsOf = (seen: readonly SeenNode[]): LastWords => new Map(seen.map((one) => [one.cloudnetId, one.snapshotAt]));

/**
 * Those of `now` that wrote nothing since `before`. Where the line between
 * two is cut without a word, both go on calling the other READY until the
 * kernel gives their connection up, which takes it up to a quarter of an hour.
 * Each node sends the others a new snapshot of itself every second, so one
 * that stays the same between two looks is an old one, and one that has none
 * at both was cut off right after it connected. Only that it moves counts, as
 * the clocks of two machines may differ. How much time there has to be
 * between the looks: LIVE.
 */
export function silentSince(before: LastWords, now: readonly SeenNode[]): SeenNode[] {
  return now.filter((one) => one.ready && !one.self && one.snapshotAt === before.get(one.cloudnetId));
}

/**
 * The name of every node the CloudNet on `nodeId` may be connected to, its
 * own included: for what must reach no stranger. So nothing is passed over
 * here. One whose name is none is "", and only one that is UNAVAILABLE is
 * not there: CloudNet calls one DISCONNECTED for a time, and its line may
 * still be open.
 */
export async function maybeConnectedTo(nodeId: string): Promise<string[]> {
  const list = obj(await ask(nodeId, "/api/v3/cluster")).nodes;
  if (!Array.isArray(list)) throw new CloudnetAnswerError("CloudNet answered without any nodes");
  return list.flatMap((one) => {
    const { node, state } = obj(one);
    if (state === "UNAVAILABLE") return [];
    const id = obj(node).uniqueId;
    return [typeof id === "string" && CLOUDNET_NODE_ID.test(id) ? id : ""];
  });
}

/** How long each look at the others' last words waits, and how many there are after the first. An object, so a test can make it short. */
export const LIVE = { waitMs: 1_000, looks: 8 };

/** The same, but `ready` only for a node that is heard from (silentSince). */
export async function clusterLiveAt(nodeId: string): Promise<SeenNode[]> {
  let now = await clusterSeenBy(nodeId);
  const first = lastWordsOf(now);
  const silent = () => silentSince(first, now);
  for (let look = 0; look < LIVE.looks && silent().length > 0; look++) {
    await new Promise((resolve) => setTimeout(resolve, LIVE.waitMs));
    now = await clusterSeenBy(nodeId);
  }
  const old = new Set(silent());
  return now.map((one) => (old.has(one) ? { ...one, ready: false, silent: true } : one));
}

/** When the CloudNet on `nodeId` was started, and where it listens for the other nodes. */
export async function cloudnetRun(nodeId: string): Promise<{ startedAt: number | null; listeners: string[] }> {
  const snapshot = obj(obj(await ask(nodeId, "/api/v3/node")).nodeInfoSnapshot);
  return { startedAt: time(snapshot.startupMillis), listeners: listenersOf(snapshot.node) };
}

/** Makes the running CloudNet on `nodeId` take the node `id` at `address` into its cluster, if it has not. */
export async function registerNode(nodeId: string, id: string, address: string): Promise<boolean> {
  const known = async () => (await clusterSeenBy(nodeId)).find((one) => one.cloudnetId === id);
  const before = await known();
  if (before?.listeners.includes(address)) return true;
  if (before) await cloudnetCommand(nodeId, `cluster remove ${id}`);
  if (!CLOUDNET_NODE_ID.test(id) || !isIpv4(address)) throw new Error("Not a node of a cluster");
  await cloudnetCommand(nodeId, `cluster add ${id} ${address}:${CLOUDNET_NODE_PORT}`);
  return (await known()) !== undefined;
}

/** Makes the running CloudNet on `nodeId` forget the node `id`, which it knows. */
export async function forgetNodeAt(nodeId: string, id: string): Promise<void> {
  if (!CLOUDNET_NODE_ID.test(id)) throw new Error("Not a node of a cluster");
  await cloudnetCommand(nodeId, `cluster remove ${id}`);
  // A command that reached no console is answered like one that did.
  if ((await clusterSeenBy(nodeId)).some((one) => one.cloudnetId === id)) throw new CloudnetAnswerError(`CloudNet still lists the node ${id}`);
}

/**
 * Lets the node `id` start no new services, or start them again; asked of
 * any node of its cluster. A node that drains and has no service left ends
 * its CloudNet by itself; systemd starts it again, and it drains no more.
 */
export async function setDraining(askedAt: string, id: string, draining: boolean): Promise<void> {
  const answer = await cloudnetRest(askedAt, { method: "PATCH", path: drainPath(id), query: { draining: String(draining) } });
  // It answers 202 and nothing else.
  if (answer.status < 200 || answer.status > 299) readJson(answer);
}

/** A task as the CloudNet on one node has it. */
export interface SeenTask {
  name: string;
  /**
   * It keeps its files and is tied to no node. They are on one machine, and
   * CloudNet does not mind: when that one is away, it starts its services on
   * another, at once and with empty files.
   */
  loose: boolean;
  /** The nodes it may run on, by CloudNet's names; none: any. */
  homes: string[];
}

/**
 * The tasks the CloudNet on `nodeId` knows. The nodes of a cluster have the
 * same ones, but for those that were deleted while one of them was away: it
 * keeps them when it is back.
 */
export async function tasksAt(nodeId: string): Promise<SeenTask[]> {
  const answer = await ask(nodeId, "/api/v3/task");
  const list = obj(answer).tasks;
  const tied = new Map(
    (Array.isArray(list) ? list.slice(0, TASKS_MAX) : []).map((one) => {
      const { name, associatedNodes } = obj(one);
      return [name, Array.isArray(associatedNodes) ? associatedNodes.slice(0, HOMES_MAX) : []] as const;
    }),
  );
  return (parseTasks(answer) ?? []).map(({ name, static: keeps }) => {
    const homes = tied.get(name) ?? [];
    return { name, loose: keeps && homes.length === 0, homes: homes.filter((id): id is string => typeof id === "string" && CLOUDNET_NODE_ID.test(id)) };
  });
}

/** Nodes of one task that are read: more than a cluster has, as those that left stay in it. */
const HOMES_MAX = 64;

/**
 * Those of `tasks` that are tied only to nodes that are not `there` any more
 * (by CloudNet's names). CloudNet starts such a task nowhere, and says
 * nothing: a node that leaves takes its name out of no task.
 */
export function orphansOf(tasks: readonly SeenTask[], there: ReadonlySet<string>): OrphanTask[] {
  return tasks.flatMap(({ name, homes }) => (homes.length > 0 && !homes.some((id) => there.has(id)) ? [{ task: name, gone: homes }] : []));
}

/** The command takes a task's name as a pattern: one with a dot or a star could mean others too, and is left to a person. */
const TASK_IN_COMMAND = /^[A-Za-z0-9_-]{1,64}$/;

/** Ties the static tasks that are tied to no node to the node `id`, which is asked itself. Says which. */
export async function tieStatics(nodeId: string, id: string): Promise<string[]> {
  if (!CLOUDNET_NODE_ID.test(id)) throw new Error("Not a node of a cluster");
  const tasks = (await tasksAt(nodeId)).flatMap(({ name, loose }) => (loose && TASK_IN_COMMAND.test(name) ? [name] : []));
  for (const task of tasks) await cloudnetCommand(nodeId, `tasks task ${task} add node ${id}`);
  return tasks;
}

/**
 * Gives a task that is tied only to nodes that left (`gone`) the node `home`,
 * as commands for a person. In this order: taken from the last one first, it
 * would be tied to nobody for a moment, and CloudNet could start it anywhere.
 */
export function newHomeCommands(task: string, home: string, gone: readonly string[]): string[] | null {
  if (!TASK_IN_COMMAND.test(task)) return null;
  return [`tasks task ${task} add node ${home}`, ...gone.map((id) => `tasks task ${task} remove node ${id}`)];
}

/** Whether the network's other nodes are let at a port by the rules of a node's install. */
const isLetIn = (port: number, [from, to] = SERVICE_PORTS) => port >= from && port <= to && port !== WIREGUARD_PORT;
/** By CloudNet's name of a node: its own range, where that is not SERVICE_PORTS (the one on the panel's machine). */
type Ranges = ReadonlyMap<string, readonly [from: number, to: number]>;

/**
 * The services that run where they should not, of an answer to GET
 * /api/v3/service. `members` is each node's address in the cluster, by
 * CloudNet's name of it. CloudNet takes an address the machine does not have
 * for 127.0.0.1 without a word, so what counts is where a service listens,
 * not what its task says.
 */
export function reachOf(answer: unknown, members: ReadonlyMap<string, string>, ranges: Ranges = new Map()): ServiceReach[] {
  const list = obj(answer).services;
  if (!Array.isArray(list)) return [];
  return list.slice(0, SERVICES_MAX).flatMap((one): ServiceReach[] => {
    const [service] = parseServices({ services: [one] }, false) ?? [];
    const own = service && members.get(service.cloudnetNode);
    // A proxy is for everyone to reach, and nobody needs to reach one that does not run.
    if (!service || own === undefined || service.kind === "proxy" || service.phase === "stopped") return [];
    const at = obj(obj(one).address);
    if (typeof at.host !== "string") return [];
    const name = { service: service.name };
    if (/^(127\.|::1$|localhost$)/.test(at.host)) return [{ ...name, problem: "loopback" }];
    if (at.host !== own) return [{ ...name, problem: "open" }];
    return typeof at.port === "number" && !isLetIn(at.port, ranges.get(service.cloudnetNode)) ? [{ ...name, problem: "port" }] : [];
  });
}

export async function serviceReach(nodeId: string, members: ReadonlyMap<string, string>, ranges?: Ranges): Promise<ServiceReach[]> {
  return reachOf(await ask(nodeId, "/api/v3/service"), members, ranges);
}
