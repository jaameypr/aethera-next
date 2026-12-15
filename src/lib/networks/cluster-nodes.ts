import "server-only";

import mongoose from "mongoose";
import {
  CLUSTER_BLOCK,
  endpointHost,
  rangeTouches,
  type WireguardPeer,
  type WireguardSpec,
} from "@/host/protocol/cluster";
import { WIREGUARD_PORT } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NodeModel, type INode, type NodeCluster, type NodeState } from "@/lib/db/models/node";
import { panelEngineId } from "@/lib/hosts";
import { isMarkedLocal } from "@/lib/nodes/local-node";
import { isOnline } from "@/lib/nodes/presence";
import type { ClusterCode, ClusterEndpoint } from "./cluster-types";

/**
 * The nodes of one network for its cluster (#63), and what one is told of
 * the others. This is the one place nodes come from for a change of a
 * cluster: always by the network's id, so an order for one network can name
 * no node, key or address of another.
 */

/** A change of a cluster that does not go on: why, as a code, and the nodes it is about. */
export class ClusterProblem extends HttpError {
  constructor(
    code: ClusterCode,
    message: string,
    /** Names of nodes of the same network. */
    readonly nodes: string[] = [],
  ) {
    super(409, message, code);
    this.name = "ClusterProblem";
  }
}

export interface ClusterNode {
  id: string;
  name: string;
  state: NodeState;
  online: boolean;
  /** On the panel's own machine now (force mode), whose firewall is the owner's: the ports the others may reach there. */
  local: { servicePorts: readonly [from: number, to: number] } | null;
  endpoint: ClusterEndpoint | null;
  cluster: NodeCluster | null;
  enrolledAt: number;
}

type NodeDoc = Pick<
  INode,
  "_id" | "name" | "state" | "lastSeenAt" | "seenAddress" | "wireguardEndpoint" | "cluster" | "enrolledAt" | "local"
>;

/** Where the others reach the node's WireGuard: what an admin set, or else where it called the panel from. */
function endpointOf(doc: NodeDoc): ClusterEndpoint | null {
  if (doc.wireguardEndpoint) {
    const host = endpointHost(doc.wireguardEndpoint.host);
    return host === null ? null : { host, port: doc.wireguardEndpoint.port, set: true };
  }
  // An IPv4 caller of an IPv6 socket.
  const seen = endpointHost(doc.seenAddress?.replace(/^::ffff:(?=\d+\.)/i, ""));
  return seen === null ? null : { host: seen, port: WIREGUARD_PORT, set: false };
}

function toNode(doc: NodeDoc, engine: string | null): ClusterNode {
  const id = doc._id.toString();
  const local = isMarkedLocal(doc, engine) ? doc.local : undefined;
  return {
    id,
    name: doc.name,
    state: doc.state,
    online: doc.state === "active" && isOnline(id, doc.lastSeenAt),
    local: local ? { servicePorts: [local.servicePorts[0], local.servicePorts[1]] } : null,
    // It calls the panel from inside the machine, at an address no other one gets to.
    endpoint: local && !doc.wireguardEndpoint ? null : endpointOf(doc),
    cluster: doc.cluster
      ? {
          state: doc.cluster.state,
          address: doc.cluster.address,
          publicKey: doc.cluster.publicKey ?? null,
          cloudnetId: doc.cluster.cloudnetId ?? null,
          outdated: doc.cluster.outdated === true,
        }
      : null,
    enrolledAt: doc.enrolledAt ? new Date(doc.enrolledAt).getTime() : Number.MAX_SAFE_INTEGER,
  };
}

/** The network's nodes that are not removed, the one enrolled first in front. */
export async function clusterNodesOf(networkId: string): Promise<ClusterNode[]> {
  await connectDB();
  const docs = await NodeModel.find({
    network: new mongoose.Types.ObjectId(networkId),
    role: "cloudnet",
    state: { $ne: "removed" },
  })
    .select("_id name state lastSeenAt seenAddress wireguardEndpoint cluster enrolledAt local")
    .lean<NodeDoc[]>();
  const engine = docs.some((doc) => doc.local) ? await panelEngineId() : null;
  return docs.map((doc) => toNode(doc, engine)).sort((a, b) => a.enrolledAt - b.enrolledAt || (a.id < b.id ? -1 : 1));
}

/** In the cluster, or on its way out of it: the others have it as a peer and an entry. */
export function isMember(node: ClusterNode): boolean {
  return node.cluster !== null && node.cluster.state !== "joining";
}

/** In the cluster, and wanted there: the others are told of these. A revoked one is not, whatever its machine still does. */
export function isActiveMember(node: ClusterNode): boolean {
  return node.state === "active" && node.cluster?.state === "member";
}

/** Those of `nodes` that were not revoked since they were read. */
export async function stillActive(nodes: ClusterNode[]): Promise<ClusterNode[]> {
  const active = await NodeModel.find({ _id: { $in: nodes.map((n) => n.id) }, state: "active" }).distinct("_id");
  const ids = new Set(active.map(String));
  return nodes.filter((n) => ids.has(n.id));
}

/**
 * The node the others are connected to: the oldest member, or while there is
 * no cluster the oldest node that runs. Its tasks and groups become the
 * network's, as it is started first.
 */
export function firstNode(nodes: ClusterNode[]): ClusterNode | null {
  return nodes.find(isActiveMember) ?? nodes.find((n) => n.state === "active") ?? null;
}

/** Writes to the node's place in the cluster, if it is (still) a node of this network. */
export async function setNodeCluster(networkId: string, nodeId: string, cluster: NodeCluster | null): Promise<void> {
  const changed = await NodeModel.updateOne(
    { _id: nodeId, network: new mongoose.Types.ObjectId(networkId), state: { $ne: "removed" } },
    cluster === null ? { $unset: { cluster: 1 } } : { $set: { cluster } },
  );
  if (changed.matchedCount === 0) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
}

/**
 * What `node` is told of `others`: each one's key, endpoint and one address.
 * All of them have an address in `range` by now, and a key they said.
 */
export function wireguardFor(node: ClusterNode, others: ClusterNode[], range: string): WireguardSpec {
  const peers = others
    .filter((other) => other.id !== node.id)
    .map((other): WireguardPeer => {
      const { endpoint, cluster } = other;
      if (!endpoint) throw new ClusterProblem("CLUSTER_NO_ENDPOINT", `It is not known where node ${other.name} is reached`, [other.name]);
      if (!cluster?.publicKey) throw new ClusterProblem("CLUSTER_NODE_FAILED", `Node ${other.name} has not said its key yet`, [other.name]);
      return { publicKey: cluster.publicKey, host: endpoint.host, port: endpoint.port, address: cluster.address };
    });
  if (!node.cluster) throw new ClusterProblem("CLUSTER_NOT_IN_ONE", `Node ${node.name} has no address in the cluster`, [node.name]);
  return { address: node.cluster.address, range, peers };
}

/**
 * Whether the endpoints can work: each one known, no two the same (two
 * machines behind one address look so until each has a port of its own),
 * and none inside the clusters' own block.
 */
export function checkEndpoints(nodes: ClusterNode[]): void {
  const unknown = nodes.filter((n) => !n.endpoint).map((n) => n.name);
  if (unknown.length) throw new ClusterProblem("CLUSTER_NO_ENDPOINT", `It is not known where these nodes are reached: ${unknown.join(", ")}`, unknown);
  const at = new Map<string, string>();
  for (const { name, endpoint } of nodes) {
    const key = `${endpoint!.host} ${endpoint!.port}`;
    const other = at.get(key);
    if (other !== undefined) {
      throw new ClusterProblem("CLUSTER_SAME_ENDPOINT", `Nodes ${other} and ${name} have the same address and port`, [other, name]);
    }
    at.set(key, name);
  }
}

/**
 * An endpoint an admin typed: a literal IP address another machine can have,
 * in its plain form, and a port. 400 CLUSTER_BAD_ENDPOINT for anything else.
 */
export function parseEndpoint(host: unknown, port: unknown): { host: string; port: number } {
  const plain = typeof host === "string" ? endpointHost(host.trim()) : null;
  const inBlock = plain !== null && !plain.includes(":") && rangeTouches(CLUSTER_BLOCK, [`${plain}/32`]);
  const at = port ?? WIREGUARD_PORT;
  if (plain === null || inBlock || typeof at !== "number" || !Number.isInteger(at) || at < 1 || at > 65535) {
    throw new HttpError(
      400,
      `A node is reached at an IP address (not one of ${CLUSTER_BLOCK}, which the clusters use) and a port from 1 to 65535`,
      "CLUSTER_BAD_ENDPOINT",
    );
  }
  return { host: plain, port: at };
}
