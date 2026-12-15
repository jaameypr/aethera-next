import "server-only";

import mongoose from "mongoose";
import { networkLogKey } from "@/lib/constants/nodes";
import { connectDB } from "@/lib/db/connection";
import { NetworkBackupModel, type INetworkBackup } from "@/lib/db/models/network-backup";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { canonicalId } from "./ids";

/**
 * The backups of static services (#61) of one node, as far as the node's own
 * record goes: how many there are, and what becomes of their records when it
 * leaves. Apart from network-backups.service, which asks the nodes: this is
 * for the code that takes a node away.
 */

/** Says in the entry of a backup's making, or of its last restore, how that ended where it did not end well. */
export async function markBackupEntry(
  networkId: string,
  action: ProjectLogAction,
  backup: string,
  result: "failed" | "unknown",
  error?: string,
): Promise<void> {
  await ProjectLogModel.findOneAndUpdate(
    { projectKey: networkLogKey(networkId), action, "details.backup": backup },
    { $set: { "details.result": result, ...(error ? { "details.error": error } : {}) } },
    { sort: { _id: -1 } },
  ).catch((err: unknown) => console.warn(`[networks] An entry (${action}) could not be marked:`, err));
}

/** A backup nobody makes any more. Nothing where its record says something else by now. */
export async function endUnmade({ _id, network }: Pick<INetworkBackup, "_id" | "network">): Promise<void> {
  const { modifiedCount } = await NetworkBackupModel.updateOne({ _id, state: "creating" }, { $set: { state: "failed", error: "INTERRUPTED" } });
  if (modifiedCount === 1) await markBackupEntry(network.toString(), "NETWORK_BACKUP_CREATED", _id.toString(), "failed", "INTERRUPTED");
}

/** A restore nobody saw the end of. Nothing where its record says something else by now, or is of a later restore. */
export async function endUnseen({ _id, network, restore }: Pick<INetworkBackup, "_id" | "network" | "restore">): Promise<void> {
  const { modifiedCount } = await NetworkBackupModel.updateOne(
    { _id, "restore.state": "running", "restore.at": restore?.at },
    { $set: { "restore.state": "unknown" } },
  );
  if (modifiedCount === 1) await markBackupEntry(network.toString(), "NETWORK_BACKUP_RESTORED", _id.toString(), "unknown");
}

/**
 * The node left, and will never say how what it did ended: that is settled
 * now. Left as it is, a backup "being made" would keep its service from
 * another one on any other node (the index one_creating).
 */
export async function settleBackupsOfNode(nodeId: string): Promise<void> {
  const id = canonicalId(nodeId);
  if (!id) return;
  await connectDB();
  const node = new mongoose.Types.ObjectId(id);
  type Doc = Pick<INetworkBackup, "_id" | "network" | "state" | "restore">;
  const open = await NetworkBackupModel.find({ node, $or: [{ state: "creating" }, { "restore.state": "running" }] })
    .select("network state restore")
    .lean<Doc[]>();
  for (const record of open) {
    if (record.state === "creating") await endUnmade(record);
    if (record.restore?.state === "running") await endUnseen(record);
  }
}

/** How many backups lie on the node, as the panel knows it. */
export async function countBackupsOfNode(nodeId: string): Promise<number> {
  const id = canonicalId(nodeId);
  if (!id) return 0;
  await connectDB();
  return NetworkBackupModel.countDocuments({ node: new mongoose.Types.ObjectId(id), state: "ready" });
}
