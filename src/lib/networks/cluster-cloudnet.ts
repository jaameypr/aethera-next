import "server-only";

import { CLOUDNET_NODE_ID, CLOUDNET_NODE_PORT, drainPath } from "@/host/protocol/cloudnet";
import { isIpv4, SERVICE_PORTS } from "@/host/protocol/cluster";
import { WIREGUARD_PORT } from "@/host/protocol/cloudnet";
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
  /** Connected to the one that says so, and ready. */
  ready: boolean;
  draining: boolean;
  listeners: string[];
}

/** The cluster's nodes as the CloudNet on `nodeId` sees them. */
export async function clusterSeenBy(nodeId: string): Promise<SeenNode[]> {
  const list = obj(await ask(nodeId, "/api/v3/cluster")).nodes;
  if (!Array.isArray(list)) throw new CloudnetAnswerError("CloudNet answered without any nodes");
  return list.slice(0, CLUSTER_NODES_MAX).flatMap((one): SeenNode[] => {
    const { node, state, nodeInfoSnapshot } = obj(one);
    const cloudnetId = obj(node).uniqueId;
    if (typeof cloudnetId !== "string" || !CLOUDNET_NODE_ID.test(cloudnetId)) return [];
    return [{ cloudnetId, ready: state === "READY", draining: obj(nodeInfoSnapshot).drain === true, listeners: listenersOf(node) }];
  });
}

/** When the CloudNet on `nodeId` was started, and where it listens for the other nodes. */
export async function cloudnetRun(nodeId: string): Promise<{ startedAt: number | null; listeners: string[] }> {
  const snapshot = obj(obj(await ask(nodeId, "/api/v3/node")).nodeInfoSnapshot);
  const at = snapshot.startupMillis;
  return { startedAt: typeof at === "number" && Number.isSafeInteger(at) ? at : null, listeners: listenersOf(snapshot.node) };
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
}

/**
 * Lets the node `id` start no new services, or start them again; asked of
 * any node of its cluster. A node that drains and has no service left ends
 * its CloudNet by itself.
 */
export async function setDraining(askedAt: string, id: string, draining: boolean): Promise<void> {
  const answer = await cloudnetRest(askedAt, { method: "PATCH", path: drainPath(id), query: { draining: String(draining) } });
  // It answers 202 and nothing else.
  if (answer.status < 200 || answer.status > 299) readJson(answer);
}

/**
 * The static tasks that are tied to no node, by their names. Their files are
 * on one machine, and CloudNet does not mind: when that one is away, it
 * starts their services on another, at once and with empty files.
 */
export async function looseStatics(nodeId: string): Promise<string[]> {
  const answer = await ask(nodeId, "/api/v3/task");
  const statics = new Set((parseTasks(answer) ?? []).flatMap((task) => (task.static ? [task.name] : [])));
  const list = obj(answer).tasks;
  if (!Array.isArray(list)) return [];
  return list.slice(0, TASKS_MAX).flatMap((one) => {
    const { name, associatedNodes } = obj(one);
    const tied = Array.isArray(associatedNodes) && associatedNodes.length > 0;
    return typeof name === "string" && statics.has(name) && !tied ? [name] : [];
  });
}

/** The command takes a task's name as a pattern: one with a dot or a star could mean others too, and is left to a person. */
const TASK_IN_COMMAND = /^[A-Za-z0-9_-]{1,64}$/;

/** Ties the static tasks that are tied to no node to the node `id`, which is asked itself. Says which. */
export async function tieStatics(nodeId: string, id: string): Promise<string[]> {
  if (!CLOUDNET_NODE_ID.test(id)) throw new Error("Not a node of a cluster");
  const tasks = (await looseStatics(nodeId)).filter((name) => TASK_IN_COMMAND.test(name));
  for (const task of tasks) await cloudnetCommand(nodeId, `tasks task ${task} add node ${id}`);
  return tasks;
}

/** Whether the network's other nodes are let at a port by the rules of a node's install. */
const isLetIn = (port: number) => port >= SERVICE_PORTS[0] && port <= SERVICE_PORTS[1] && port !== WIREGUARD_PORT;

/**
 * The services that run where they should not, of an answer to GET
 * /api/v3/service. `members` is each node's address in the cluster, by
 * CloudNet's name of it. CloudNet takes an address the machine does not have
 * for 127.0.0.1 without a word, so what counts is where a service listens,
 * not what its task says.
 */
export function reachOf(answer: unknown, members: ReadonlyMap<string, string>): ServiceReach[] {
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
    return typeof at.port === "number" && !isLetIn(at.port) ? [{ ...name, problem: "port" }] : [];
  });
}

export async function serviceReach(nodeId: string, members: ReadonlyMap<string, string>): Promise<ServiceReach[]> {
  return reachOf(await ask(nodeId, "/api/v3/service"), members);
}
