import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import {
  NETWORK_KEY,
  NETWORK_KEY_MAX,
  NETWORK_KEY_MIN,
  NETWORK_NAME_MAX,
  NetworkModel,
} from "@/lib/db/models/network";
import { NodeModel } from "@/lib/db/models/node";
import { ProjectLogModel } from "@/lib/db/models/project-log";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { badRequest, HttpError } from "@/lib/api/errors";

export { NETWORK_KEY };

/**
 * CloudNet networks, as far as #56 needs them: one is made in the "Add
 * node" dialog (behind nodes.manage), and a new CloudNet node picks a free
 * one. Their pages, and the networks.* permissions, come with #57.
 */

export interface NetworkRow {
  id: string;
  name: string;
  key: string;
}

/** Whether `key` may name a network: the project key's rule, 2 to 32 characters. */
export function isNetworkKey(key: unknown): key is string {
  return (
    typeof key === "string" && key.length >= NETWORK_KEY_MIN && key.length <= NETWORK_KEY_MAX && NETWORK_KEY.test(key)
  );
}

/** A network's name as it is kept: trimmed, 1 to 40 characters; null for anything else. */
export function networkName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= NETWORK_NAME_MAX ? trimmed : null;
}

/** Makes a network, logged with the nodes. A key that is taken is a conflict. */
export async function createNetwork(name: string, key: string, ownerId: string): Promise<NetworkRow> {
  const kept = networkName(name);
  if (!kept) throw badRequest(`A network's name has 1 to ${NETWORK_NAME_MAX} characters`);
  if (!isNetworkKey(key)) {
    throw badRequest(
      `A network's key has ${NETWORK_KEY_MIN} to ${NETWORK_KEY_MAX} lower-case letters and digits, in groups joined by single dashes`,
    );
  }
  if (!mongoose.Types.ObjectId.isValid(ownerId)) throw badRequest("Not a user");
  await connectDB();
  let made;
  try {
    made = await NetworkModel.create({ name: kept, key, owner: ownerId });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new HttpError(409, "A network with this key exists", "NETWORK_KEY_TAKEN");
    throw err;
  }
  const row = { id: made._id.toString(), name: made.name, key: made.key };
  await ProjectLogModel.create({
    projectKey: NODES_LOG_KEY,
    action: "NETWORK_CREATED",
    actor: ownerId,
    details: { networkId: row.id, networkName: row.name, networkKey: row.key },
  });
  return row;
}

/** The ids of the networks a pending or active node belongs to. */
async function takenNetworks(): Promise<mongoose.Types.ObjectId[]> {
  return NodeModel.distinct("network", {
    state: { $in: ["pending", "active"] },
    network: { $type: "objectId" },
  });
}

/** A network a CloudNet node waits in for its install, with the node's name. */
export interface WaitingNetworkRow extends NetworkRow {
  nodeName: string;
}

/**
 * The networks of the CloudNet nodes that wait for their install, by node
 * name: the "Add node" dialog keeps such a node in its network when it is
 * added again (a new command for it).
 */
export async function listWaitingNetworks(): Promise<WaitingNetworkRow[]> {
  await connectDB();
  const waiting = await NodeModel.find({ state: "pending", role: "cloudnet", network: { $type: "objectId" } })
    .select("name network")
    .sort({ name: 1 })
    .lean<{ name: string; network: mongoose.Types.ObjectId }[]>();
  if (!waiting.length) return [];
  const docs = await NetworkModel.find({ _id: { $in: waiting.map((n) => n.network) } })
    .select("name key")
    .lean<{ _id: mongoose.Types.ObjectId; name: string; key: string }[]>();
  const byId = new Map(docs.map((n) => [n._id.toString(), n]));
  return waiting.flatMap((node) => {
    const net = byId.get(node.network.toString());
    return net ? [{ id: net._id.toString(), name: net.name, key: net.key, nodeName: node.name }] : [];
  });
}

/** The networks a new CloudNet node may join: those without a pending or active node, by name. */
export async function listFreeNetworks(): Promise<NetworkRow[]> {
  await connectDB();
  const taken = await takenNetworks();
  const docs = await NetworkModel.find({ _id: { $nin: taken } })
    .select("name key")
    .sort({ name: 1, key: 1 })
    .lean<{ _id: mongoose.Types.ObjectId; name: string; key: string }[]>();
  return docs.map((n) => ({ id: n._id.toString(), name: n.name, key: n.key }));
}
