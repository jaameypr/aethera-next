import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { HttpError } from "@/lib/api/errors";
import { localNode } from "@/lib/nodes/local-node";
import type { NodeRow } from "@/lib/nodes/node.service";
import { recordedSupport, settleRunnerUpdates, updatesItself } from "@/lib/nodes/node-update.service";
import { isOnline } from "@/lib/nodes/presence";
import type { RunnerSupport } from "@/lib/nodes/runner-support";
import { canonicalId } from "./ids";
import type { NetworkAccess } from "./network-access";

/**
 * The CloudNet nodes of a network (#57), as its members see them: a narrow
 * row with no address, key, capacity or token (Ruling 25). A node id that a
 * route takes is bound to the route's network by nodeOfNetwork.
 */
export interface NetworkNodeRow {
  id: string;
  name: string;
  state: NodeRow["state"];
  online: boolean;
  /** The CloudNet version the node's runner said; null until it said one. */
  cloudnetVersion: string | null;
  /** Whether it is the one on the panel's own machine (#64); what it may use there is the node admins'. */
  local: boolean;
}

/** What a node's runner needs (#65), for who may manage nodes: whether the panel serves it, and its update. */
export interface NetworkNodeRunner {
  version: string | null;
  support: RunnerSupport | null;
  updatesItself: boolean;
  update: { state: "running" | "failed"; at: string; error: string | null } | null;
}

type NodeDoc = Pick<INode, "_id" | "name" | "state" | "lastSeenAt" | "cloudnetVersion">;

function toRow(n: NodeDoc, here: string | undefined): NetworkNodeRow {
  const id = n._id.toString();
  return {
    id,
    name: n.name,
    state: n.state,
    online: n.state === "active" && isOnline(id, n.lastSeenAt),
    cloudnetVersion: n.cloudnetVersion ?? null,
    local: id === here,
  };
}

/** The nodes of a network that are not removed: active, then pending, then revoked, by name. */
export async function listNodesOfNetwork(networkId: string): Promise<NetworkNodeRow[]> {
  const id = canonicalId(networkId);
  if (!id) return [];
  await connectDB();
  const docs = await NodeModel.find({ network: id, role: "cloudnet", state: { $ne: "removed" } })
    .select("_id name state lastSeenAt cloudnetVersion")
    .lean<NodeDoc[]>();
  const here = (await localNode())?.id;
  const order: Record<string, number> = { active: 0, pending: 1, revoked: 2 };
  return docs
    .map((n) => toRow(n, here))
    .sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || a.name.localeCompare(b.name));
}

/** The runners of the network's active nodes, by node id. */
export async function runnersOfNetwork(networkId: string): Promise<Record<string, NetworkNodeRunner>> {
  const id = canonicalId(networkId);
  if (!id) return {};
  await connectDB();
  // An update whose runner never came back is shown as failed.
  await settleRunnerUpdates().catch((err) => console.warn("[networks] Settling runner updates failed:", err));
  const docs = await NodeModel.find({ network: id, role: "cloudnet", state: "active" })
    .select("_id role runnerVersion runnerProtocol runnerImage update")
    .lean<Pick<INode, "_id" | "role" | "runnerVersion" | "runnerProtocol" | "runnerImage" | "update">[]>();
  return Object.fromEntries(
    docs.map((n) => [
      n._id.toString(),
      {
        version: n.runnerVersion ?? null,
        support: recordedSupport(n),
        updatesItself: updatesItself(n),
        update: n.update ? { state: n.update.state, at: new Date(n.update.at).toISOString(), error: n.update.error ?? null } : null,
      },
    ]),
  );
}

/**
 * The node `nodeId` of the network the user has access to. A node of another
 * network, a removed one, and an id that is no node's are all 404, so a route
 * sends nothing to it and logs nothing about it.
 */
export async function nodeOfNetwork(access: NetworkAccess, nodeId: string): Promise<NetworkNodeRow> {
  const id = canonicalId(nodeId);
  if (!id) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  await connectDB();
  const doc = await NodeModel.findOne({
    _id: id,
    network: new mongoose.Types.ObjectId(access.id),
    role: "cloudnet",
    state: { $ne: "removed" },
  })
    .select("_id name state lastSeenAt cloudnetVersion")
    .lean<NodeDoc>();
  if (!doc) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  return toRow(doc, (await localNode())?.id);
}

/** Per network id: its live nodes (pending or active), and how many of them are online. */
export async function nodeCountsByNetwork(): Promise<Map<string, { nodes: number; online: number }>> {
  await connectDB();
  const docs = await NodeModel.find({
    role: "cloudnet",
    network: { $type: "objectId" },
    state: { $in: ["pending", "active"] },
  })
    .select("_id network state lastSeenAt")
    .lean<(Pick<INode, "_id" | "state" | "lastSeenAt"> & { network: mongoose.Types.ObjectId })[]>();
  const counts = new Map<string, { nodes: number; online: number }>();
  for (const n of docs) {
    const key = n.network.toString();
    const count = counts.get(key) ?? { nodes: 0, online: 0 };
    count.nodes += 1;
    if (n.state === "active" && isOnline(n._id.toString(), n.lastSeenAt)) count.online += 1;
    counts.set(key, count);
  }
  return counts;
}
