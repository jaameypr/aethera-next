import "server-only";

import type mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { NetworkBackupModel } from "@/lib/db/models/network-backup";
import { NetworkServiceModel } from "@/lib/db/models/network-service";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { removeNode } from "@/lib/nodes/node.service";
import { objectIdOf } from "./ids";
import type { NetworkAccess } from "./network-access";
import { changeWithEntry } from "./network-log";
import { letGoOfNetworkState } from "./network-state";

/**
 * Deleting a network (design 6.11, #65). Its owner does it, by typing its
 * name, and only once every node of it is revoked or removed: a node that
 * still holds its key, or waits for its install, is in the way.
 *
 * What goes: the network's record with its members and its cluster id, what
 * the panel keeps for it in records of its own (RECORDS_OF_A_NETWORK), and
 * its revoked nodes from the list of nodes (they become removed ones, so
 * that their keys are never taken again). What stays: the log, which is only
 * added to, under the network's id and the name it had; and everything on
 * the machines, until it is uninstalled there (the page shows how).
 */

/** Matches the id of every network that is gone: none of the ones there are. */
type Gone = { $nin: mongoose.Types.ObjectId[] };

/**
 * The records of a network besides its own one, by their model's file in
 * lib/db/models: each deletes what it has of the networks that are gone, the
 * one just deleted and what an earlier deletion could not delete. A test
 * asks that every model there that names a network has its line.
 */
export const RECORDS_OF_A_NETWORK: Record<string, (network: Gone) => Promise<unknown>> = {
  "network-service": (network) => NetworkServiceModel.deleteMany({ network }),
  // The archives themselves are on the nodes, until those are uninstalled with --purge.
  "network-backup": (network) => NetworkBackupModel.deleteMany({ network }),
};

/** A node that is in the way: it runs, or waits for its install. */
export interface NodeInTheWay {
  name: string;
  state: "active" | "pending";
}

export interface NetworkDeletion {
  /** Only the owner deletes a network. */
  allowed: boolean;
  inTheWay: NodeInTheWay[];
  members: number;
  /** Revoked nodes: what was installed on their machines is there until it is uninstalled. */
  revoked: string[];
}

const nodesOf = (networkId: string, states: INode["state"][]) =>
  NodeModel.find({ network: objectIdOf(networkId), state: { $in: states } })
    .select("name state")
    .sort({ name: 1 })
    .lean<Pick<INode, "_id" | "name" | "state">[]>();

/** What stands in the way of deleting the network, and what goes with it. */
export async function networkDeletion(access: NetworkAccess): Promise<NetworkDeletion> {
  await connectDB();
  const [live, revoked, network] = await Promise.all([
    nodesOf(access.id, ["active", "pending"]),
    nodesOf(access.id, ["revoked"]),
    NetworkModel.findById(access.id).select("members").lean<Pick<INetwork, "members">>(),
  ]);
  return {
    allowed: access.role === "owner",
    inTheWay: live.map((n) => ({ name: n.name, state: n.state as NodeInTheWay["state"] })),
    members: network?.members?.length ?? 0,
    revoked: revoked.map((n) => n.name),
  };
}

/** Deletes the network; `confirmation` is its name, typed by its owner. */
export async function deleteNetwork(access: NetworkAccess, actorId: string, confirmation: unknown): Promise<void> {
  const owner = objectIdOf(actorId);
  if (access.role !== "owner" || !owner) throw new HttpError(403, "Only its owner deletes a network", "NETWORK_OWNER_ONLY");
  const deletion = await networkDeletion(access);
  if (deletion.inTheWay.length) {
    throw new HttpError(
      409,
      `Nodes are still in this network (${deletion.inTheWay.map((n) => n.name).join(", ")}): revoke them first`,
      "NETWORK_HAS_NODES",
    );
  }
  const network = await NetworkModel.findById(access.id).select("key name").lean<Pick<INetwork, "_id" | "key" | "name">>();
  if (!network) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  if (confirmation !== network.name) throw new HttpError(400, "The name typed is not the network's", "CONFIRM_NAME");

  const deleted = await changeWithEntry(
    access.id,
    "NETWORK_DELETED",
    actorId,
    { networkId: access.id, networkKey: network.key, networkName: network.name, members: deletion.members, nodes: deletion.revoked.join(", ") },
    async () => (await NetworkModel.deleteOne({ _id: network._id, owner, name: network.name })).deletedCount === 1,
  );
  if (!deleted) throw new HttpError(409, "The network was changed meanwhile: load it again", "NETWORK_CHANGED");

  // Nobody has access to what is left of it. What cannot be deleted now is
  // said in the server's log: it hurts no one, and the network is not brought
  // back for it.
  letGoOfNetworkState(access.id);
  await removeNodesOf(access.id, actorId).catch((err) => console.warn("[networks] The nodes of a deleted network are left:", err));
  // Last, so that no node and no read of the network under way makes new ones.
  await removeRecordsOfGoneNetworks().catch((err) => console.warn("[networks] The records of a deleted network are left:", err));
}

/**
 * Takes what nodes the network still had off the list, also those that were
 * in its cluster: no node is left that has them as a peer. One somebody was
 * adding in the same moment loses its key with its network.
 */
async function removeNodesOf(networkId: string, actorId: string): Promise<void> {
  for (const node of await nodesOf(networkId, ["active", "pending", "revoked"])) {
    await removeNode(node._id.toString(), actorId, { leaveData: true, leftCluster: true }).catch((err) =>
      console.warn(`[networks] Node "${node.name}" of a deleted network could not be taken off the list:`, err),
    );
  }
}

async function removeRecordsOfGoneNetworks(): Promise<void> {
  const gone: Gone = { $nin: await NetworkModel.distinct("_id") };
  for (const [what, remove] of Object.entries(RECORDS_OF_A_NETWORK)) {
    await remove(gone).catch((err) => console.warn(`[networks] The records ${what} of a deleted network are left:`, err));
  }
}
