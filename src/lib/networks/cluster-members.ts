import "server-only";

import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { isHostError, type HostErrorCode } from "@/host/errors";
import type { ClusterConfigSpec, ClusterStatus } from "@/host/protocol/cluster";
import { publicErrorMessage } from "@/lib/api/errors";
import { NetworkModel } from "@/lib/db/models/network";
import { CLOUDNET_STOP_SECONDS } from "@/lib/nodes/install-cloudnet";
import { nodeClusterStatus, setNodeClusterConfig, setNodeWireguard } from "@/lib/nodes/cloudnet.service";
import { cloudnetRun, clusterSeenBy, forgetNodeAt, registerNode } from "./cluster-cloudnet";
import { ClusterProblem, setNodeCluster, stillActive, wireguardFor, type ClusterNode } from "./cluster-nodes";
import type { ClusterCode } from "./cluster-types";

/** The steps more than one change of a cluster takes (#63). */

/** How long each step waits. An object, so a test can make it short. */
export const CLUSTER_WAITS = {
  pollMs: 2_500,
  /** Two nodes whose keepalives go out every 25 s. */
  handshakeMs: 60_000,
  /** CloudNet's launcher gives it 30 s to end, its unit gives its services CLOUDNET_STOP_SECONDS more, and then it starts again. */
  backMs: (30 + CLOUDNET_STOP_SECONDS + 120) * 1000,
  wholeMs: 90_000,
  stopMs: 2 * 60_000,
};

export const pause = (ms: number = CLUSTER_WAITS.pollMs) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Asks again until `check` is true, or `ms` have passed. What it throws counts as "not yet": a CloudNet that restarts does not answer. */
export async function until(ms: number, check: () => Promise<boolean>): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check().catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await pause();
  }
}

/** Why a node did not do its part, where that says more than that it failed. */
const CODE_OF: { [code in HostErrorCode]?: ClusterCode } = {
  HOST_UNREACHABLE: "CLUSTER_NODE_OFFLINE",
  BACKUP_BUSY: "CLUSTER_BACKUP_RUNS",
  RANGE_TAKEN: "CLUSTER_RANGE_USED",
};

/** Runs `work` for a node; what fails there names the node. */
export async function at<T>(node: Pick<ClusterNode, "name">, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ClusterProblem) throw err;
    console.warn(`[networks] Node ${node.name} did not take its part of a cluster:`, err);
    throw new ClusterProblem(
      (isHostError(err) && CODE_OF[err.code]) || "CLUSTER_NODE_FAILED",
      `Node ${node.name}: ${publicErrorMessage(err)}`,
      [node.name],
    );
  }
}

/** Does `work` for every node at once, waits for all of them, and then throws what the first that failed said. */
export async function forAll<T>(nodes: ClusterNode[], work: (node: ClusterNode) => Promise<T>): Promise<T[]> {
  const done = await Promise.allSettled(nodes.map((node) => at(node, () => work(node))));
  const failed = done.find((one) => one.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((one) => (one as PromiseFulfilledResult<T>).value);
}

export const statusOf = (nodes: ClusterNode[]): Promise<ClusterStatus[]> => forAll(nodes, (node) => nodeClusterStatus(node.id));

/** The network's CloudNet cluster id; one from before networks had one gets it now. */
export async function clusterIdOf(networkId: string): Promise<string> {
  const _id = new mongoose.Types.ObjectId(networkId);
  const read = async () => (await NetworkModel.findById(_id).select("+clusterId").lean<{ clusterId?: string | null }>())?.clusterId;
  const known = await read();
  if (known) return known;
  // Past the model, whose rule is that nobody changes it: here it has none yet.
  await NetworkModel.collection.updateOne({ _id, clusterId: null }, { $set: { clusterId: randomUUID() } });
  const made = await read();
  if (!made) throw new Error("The network has no cluster id");
  return made;
}

/** Puts `members` (and nobody else) in place as the peers of each of `nodes`. */
export async function putPeers(nodes: ClusterNode[], members: ClusterNode[], range: string): Promise<void> {
  await forAll(nodes, (node) => setNodeWireguard(node.id, wireguardFor(node, members, range)));
}

/** CloudNet's cluster as `node` has it in its config: itself, and the other `members`. */
export function configFor(node: ClusterNode, members: ClusterNode[], clusterId: string, restart: boolean): ClusterConfigSpec {
  const named = (one: ClusterNode) => {
    if (!one.cluster?.cloudnetId) throw new ClusterProblem("CLUSTER_NODE_FAILED", `Node ${one.name} has no name in CloudNet yet`, [one.name]);
    return { id: one.cluster.cloudnetId, address: one.cluster.address };
  };
  const others = members.filter((one) => one.id !== node.id).map(named);
  return { clusterId, self: named(node).id, nodes: others, restart };
}

/**
 * Restarts the node's CloudNet with a new config (null: alone again), and
 * waits until it is back: another run than before, listening at `address`.
 */
export async function restartWith(node: ClusterNode, config: ClusterConfigSpec | null, address: string): Promise<boolean> {
  const before = (await cloudnetRun(node.id).catch(() => null))?.startedAt ?? null;
  await setNodeClusterConfig(node.id, config);
  return until(CLUSTER_WAITS.backMs, async () => {
    const run = await cloudnetRun(node.id);
    return (before === null || run.startedAt !== before) && run.listeners.includes(address);
  });
}

/**
 * Gives a member that runs on the cluster as it is now: its config for the
 * next start, and to its running CloudNet the nodes it does not know, less
 * those that are none of the cluster's any more. No restart. `members` may
 * have been read a while ago: one revoked since is none of them.
 */
export async function tellMember(networkId: string, node: ClusterNode, all: ClusterNode[], clusterId: string): Promise<void> {
  const members = await stillActive(all);
  await setNodeClusterConfig(node.id, configFor(node, members, clusterId, false));
  const wanted = new Set(members.map((one) => one.cluster?.cloudnetId));
  for (const { cloudnetId } of await clusterSeenBy(node.id)) {
    if (cloudnetId !== node.cluster!.cloudnetId && !wanted.has(cloudnetId)) await forgetNodeAt(node.id, cloudnetId);
  }
  for (const other of members) {
    if (other.id === node.id || !other.cluster?.cloudnetId) continue;
    if (!(await registerNode(node.id, other.cluster.cloudnetId, other.cluster.address))) {
      throw new ClusterProblem("CLUSTER_NOT_REGISTERED", `CloudNet on node ${node.name} did not take node ${other.name} in`, [node.name, other.name]);
    }
  }
  await setNodeCluster(networkId, node.id, { ...node.cluster!, outdated: false });
}

/** Marks a member that could not be told of a change. */
export async function markOutdated(networkId: string, node: ClusterNode): Promise<void> {
  if (node.cluster) await setNodeCluster(networkId, node.id, { ...node.cluster, outdated: true });
}
