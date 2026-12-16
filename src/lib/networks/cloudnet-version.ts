import "server-only";

import { CLOUDNET_CURRENT, CLOUDNET_RELEASES, compareCloudnetVersions, type CloudnetRelease } from "@/host/protocol/cloudnet-releases";
import type { RunnerVersion } from "@/host/protocol/messages";
import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { objectIdOf } from "./ids";
import { changeWithEntry } from "./network-log";

/**
 * The CloudNet version of a network (#65). One version per network, kept on
 * its record: the installer's when the first node enrolls, then what an
 * update of the network put on all its nodes (cloudnet-update.ts). What the
 * nodes say is followed where it was done on them (`update-cloudnet` by
 * root), and once for a network from before the version was kept.
 *
 * The versions this panel supports are the list the runner and its root
 * helper carry too (host/protocol/cloudnet-releases.ts): no other one is
 * installed or updated to.
 */

/** Where a version stands: `needed` is older than any this panel supports, `too-new` newer (or of a form it does not know). */
export type CloudnetVersionState = "current" | "available" | "needed" | "too-new" | "unknown";

export function cloudnetVersionState(
  version: string | null,
  releases: readonly CloudnetRelease[] = CLOUDNET_RELEASES,
): CloudnetVersionState {
  if (version === null) return "unknown";
  const order = compareCloudnetVersions(version, releases[releases.length - 1].version);
  if (order === 0) return "current";
  if (order === null || order > 0) return "too-new";
  return releases.some((r) => r.version === version) ? "available" : "needed";
}

/** The versions this panel supports, newest first. */
export function supportedCloudnetVersions(): string[] {
  return CLOUDNET_RELEASES.map((r) => r.version).reverse();
}

/**
 * Refuses a new node for a network whose other nodes run another CloudNet
 * than the installer brings: nodes of two versions do not make one cluster.
 */
export async function assertInstallerFits(networkId: string, waitingNodeId?: string): Promise<void> {
  const other = await NodeModel.exists({
    network: objectIdOf(networkId),
    state: "active",
    cloudnetVersion: { $exists: true, $ne: CLOUDNET_CURRENT.version },
    ...(waitingNodeId ? { _id: { $ne: waitingNodeId } } : {}),
  });
  if (other) {
    throw new HttpError(
      409,
      `The nodes of this network run another CloudNet than ${CLOUDNET_CURRENT.version}, which a new node gets: update the network's CloudNet first`,
      "NETWORK_CLOUDNET_OTHER",
    );
  }
}

/** A node enrolled: when it is the network's only one, the network is pinned to what the installer puts there. */
export async function pinAtEnrollment(networkId: string, nodeId: string): Promise<void> {
  const _id = objectIdOf(networkId);
  if (!_id) return;
  if (await NodeModel.exists({ network: _id, state: "active", _id: { $ne: nodeId } })) return;
  await NetworkModel.updateOne(
    { _id, "cloudnetUpdate.state": { $ne: "running" } },
    // An update of the machines before says nothing of this one.
    { $set: { cloudnetVersion: CLOUDNET_CURRENT.version }, $unset: { cloudnetUpdate: 1 } },
  );
}

/**
 * A node said its CloudNet version (onRunnerVersion). The network's follows
 * once all its active nodes say the same and no update of the panel's is
 * under way; a change is logged as done by hand on the node.
 */
export async function noteCloudnetVersion(nodeId: string, said: Pick<RunnerVersion, "cloudnetVersion">): Promise<void> {
  const version = said.cloudnetVersion;
  if (!version) return;
  await connectDB();
  const node = await NodeModel.findOne({ _id: nodeId, state: "active", role: "cloudnet" })
    .select("name network")
    .lean<Pick<INode, "_id" | "name" | "network">>();
  if (!node?.network) return;
  const network = await NetworkModel.findOne({ _id: node.network, "cloudnetUpdate.state": { $ne: "running" } })
    .select("key name cloudnetVersion")
    .lean<Pick<INetwork, "_id" | "key" | "name" | "cloudnetVersion">>();
  if (!network || (network.cloudnetVersion ?? null) === version) return;
  if (await NodeModel.exists({ network: node.network, state: "active", _id: { $ne: node._id }, cloudnetVersion: { $ne: version } })) return;

  const from = network.cloudnetVersion ?? null;
  const follow = async () => {
    const res = await NetworkModel.updateOne(
      { _id: network._id, cloudnetVersion: from, "cloudnetUpdate.state": { $ne: "running" } },
      // A failed update is of no interest once the version came another way.
      { $set: { cloudnetVersion: version }, $unset: { cloudnetUpdate: 1 } },
    );
    return res.modifiedCount === 1;
  };
  // The first one it ever heard is no change.
  if (from === null) {
    await follow();
    return;
  }
  // Done on the node, by whoever is root there: no user of the panel.
  await changeWithEntry(
    network._id.toString(),
    "NETWORK_CLOUDNET_UPDATED",
    node._id.toString(),
    { networkId: network._id.toString(), networkKey: network.key, networkName: network.name, from, to: version, nodeName: node.name, byHand: true },
    follow,
  );
}
