import "server-only";

import { isHostError } from "@/host/errors";
import { publicErrorMessage } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel } from "@/lib/db/models/network";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { keepNodePeers } from "@/lib/nodes/cloudnet.service";
import { isOnline, onNodeConnected } from "@/lib/nodes/presence";
import { clusterSeenBy, forgetNodeAt } from "./cluster-cloudnet";
import { logNetworkAction } from "./network-log";

/**
 * A node is revoked because its machine is lost or taken over, so the
 * network's other nodes shut it out at once (#63): no person is asked, and
 * no CloudNet restarts.
 *
 * Who still has to is on the revoked node's record (`stillPeerOf`), written
 * with the revoke itself (node.service.ts), and goes only once that node
 * said it is done. So a node that is away is told when it is back, also by
 * a panel that was restarted since. The revoke waits for none of this. A
 * node that is there and does not do it is asked again and again; the Nodes
 * tab names it until then.
 *
 * The order says who may stay, not who must go (keepNodePeers): it lets
 * nobody in, and can be given at any time, also while a change of the
 * cluster is under way. Such a change names nobody who is revoked by then.
 */

/** How long until a node that is there and did not do it is asked again. An object, so a test can make it short. */
export const SHUT_OUT = { againMs: 30_000 };

interface Line {
  tail: Promise<void>;
  again: ReturnType<typeof setTimeout> | null;
  /** The revoked nodes whose entry in the log says already that this one still has them as a peer. */
  said: Set<string>;
}

declare global {
  var aetheraShutOuts: Map<string, Line> | undefined;
}

function lineOf(nodeId: string): Line {
  const lines = (globalThis.aetheraShutOuts ??= new Map());
  let line = lines.get(nodeId);
  if (!line) lines.set(nodeId, (line = { tail: Promise.resolve(), again: null, said: new Set() }));
  return line;
}

type Doc = Pick<INode, "_id" | "name" | "network" | "cluster" | "revokedBy">;

/** Has the node shut out every revoked one it still owes that. One run per node at a time; never throws. */
export function shutOutAt(nodeId: string): Promise<void> {
  const line = lineOf(nodeId);
  if (line.again) clearTimeout(line.again);
  line.again = null;
  line.tail = line.tail
    .then(() => run(nodeId, line))
    .catch((err: unknown) => {
      console.error(`[networks] Whom node ${nodeId} still has to shut out could not be seen to:`, err);
      askAgain(nodeId, line);
    });
  return line.tail;
}

function askAgain(nodeId: string, line: Line): void {
  if (line.again) clearTimeout(line.again);
  line.again = setTimeout(() => {
    line.again = null;
    // One that went away is asked when it connects.
    if (isOnline(nodeId)) void shutOutAt(nodeId);
  }, SHUT_OUT.againMs);
  line.again.unref?.();
}

async function run(nodeId: string, line: Line): Promise<void> {
  await connectDB();
  const node = await NodeModel.findOne({ _id: nodeId, state: "active" }).select("name network cluster").lean<Doc>();
  if (!node?.network) return;
  const owed = await NodeModel.find({ network: node.network, stillPeerOf: node._id }).select("name network cluster revokedBy").lean<Doc[]>();
  if (owed.length === 0) return;
  // A node gets its place in the cluster before any order for its peers: without one it is no peer, and has none.
  const peers = node.cluster ? owed.filter((one) => one.cluster) : [];
  if (peers.length > 0) {
    try {
      await keepNodePeers(nodeId);
    } catch (err) {
      console.warn(`[networks] Node ${node.name} may still let in ${peers.map((one) => one.name).join(", ")}:`, err);
      const away = isHostError(err) && err.code === "HOST_UNREACHABLE";
      for (const one of peers) {
        if (line.said.has(one._id.toString())) continue;
        line.said.add(one._id.toString());
        await log(node, one, { result: "failed", away, reason: publicErrorMessage(err).slice(0, 500) });
      }
      askAgain(nodeId, line);
      return;
    }
  }
  await NodeModel.updateMany({ _id: { $in: owed.map((one) => one._id) } }, { $pull: { stillPeerOf: node._id } });
  for (const one of peers) {
    line.said.delete(one._id.toString());
    await log(node, one, {});
  }
  for (const one of peers) await forget(node, one);
}

/** The entry in the network's log. What was done is done without it, and one that failed is on the Nodes tab. */
async function log(node: Doc, revoked: Doc, outcome: Record<string, unknown>): Promise<void> {
  try {
    const networkId = node.network!.toString();
    const network = await NetworkModel.findById(networkId).select("name key").lean<{ name: string; key: string }>();
    if (!network || !revoked.revokedBy) return;
    await logNetworkAction(networkId, "NETWORK_NODE_SHUT_OUT", revoked.revokedBy.toString(), {
      networkId,
      networkKey: network.key,
      networkName: network.name,
      nodeId: node._id.toString(),
      nodeName: node.name,
      revokedId: revoked._id.toString(),
      revokedName: revoked.name,
      ...outcome,
    });
  } catch (err) {
    console.warn(`[networks] That node ${node.name} shuts out ${revoked.name} was not written to the log:`, err);
  }
}

/**
 * CloudNet's own list on the node, while it runs. The machine is shut out
 * without it: an entry that cannot be taken out now waits for "apply".
 */
async function forget(node: Doc, revoked: Doc): Promise<void> {
  const id = revoked.cluster?.cloudnetId;
  if (!id || node.cluster?.state === "joining") return;
  try {
    // The machine may be in the network again as a new node, with CloudNet's name of before.
    if (await NodeModel.exists({ network: node.network, state: "active", "cluster.cloudnetId": id })) return;
    const nodeId = node._id.toString();
    if ((await clusterSeenBy(nodeId)).some((one) => one.cloudnetId === id)) await forgetNodeAt(nodeId, id);
  } catch (err) {
    console.warn(`[networks] CloudNet on node ${node.name} still lists the revoked node ${revoked.name}:`, err);
    await NodeModel.updateOne({ _id: node._id, "cluster.state": "member" }, { $set: { "cluster.outdated": true } });
  }
}

/**
 * Called once, when the panel starts: whoever owes it is asked as soon as it
 * connects, and at once if it is there already.
 */
export async function followShutOuts(): Promise<() => void> {
  const stop = onNodeConnected((nodeId) => void shutOutAt(nodeId), { roles: ["cloudnet"] });
  await connectDB();
  for (const id of await NodeModel.distinct("stillPeerOf")) {
    if (isOnline(String(id))) void shutOutAt(String(id));
  }
  return stop;
}

/** A node that may still let a revoked one of its network in, as the Nodes tab names it. */
export async function stillLetIn(networkId: string): Promise<{ nodeId: string; revoked: string }[]> {
  await connectDB();
  // One that never had a place in the cluster was nobody's peer.
  const owed = await NodeModel.find({ network: networkId, cluster: { $exists: true }, "stillPeerOf.0": { $exists: true } })
    .select("name stillPeerOf")
    .sort({ _id: 1 })
    .lean<Pick<INode, "name" | "stillPeerOf">[]>();
  return owed.flatMap((one) => one.stillPeerOf!.map((id) => ({ nodeId: id.toString(), revoked: one.name })));
}

/** For tests: resolves once every node asked so far has answered. */
export async function shutOutsDone(): Promise<void> {
  await Promise.all([...(globalThis.aetheraShutOuts?.values() ?? [])].map((line) => line.tail));
}

/** For tests: nobody is asked again. */
export function forgetShutOuts(): void {
  for (const line of globalThis.aetheraShutOuts?.values() ?? []) if (line.again) clearTimeout(line.again);
  globalThis.aetheraShutOuts?.clear();
}
