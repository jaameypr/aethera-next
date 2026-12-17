import "server-only";

import { HostError } from "@/host/errors";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { RESTORE_COPY_SWEPT_MS, RestoreCopyModel } from "@/lib/db/models/restore-copy";
import { NodeModel } from "@/lib/db/models/node";
import { ServerModel } from "@/lib/db/models/server";
import { hostFor, LOCAL_HOST_ID } from "@/lib/hosts";
import { isOnline, onNodeConnected } from "@/lib/nodes/presence";
import { runningBackupJobs } from "@/lib/nodes/remote-host";
import { issueMinecraftSaveOn } from "@/lib/services/minecraft-saves";
import { drivenHere, releaseLeftRestore } from "@/lib/services/server-restore";

// ---------------------------------------------------------------------------
// What a backup job on a node left open while the panel could not reach the
// node (or while the panel was stopped), settled once the node is there:
//
// - a server a restore went on into: given free when the node says the
//   restore has ended (its runner refuses to start it until then);
// - a server whose auto-save was turned off for a backup: save-on is sent
//   again until it gets through;
// - an archive a failed backup may have finished there anyway: removed, once
//   no backup of that server runs there any more.
//
// Settled when a node connects, and then every little while as long as
// something is open on a node that is there (its job may end any time).
// Nothing of this happens without nodes.
// ---------------------------------------------------------------------------

export const settleTiming = { retryMs: 60_000 };

const ENDED = ["failed", "completed"] as const;

declare global {
  var aetheraBackupSettle:
    | { watching: boolean; timer: ReturnType<typeof setTimeout> | null; passes: Map<string, Promise<boolean>> }
    | undefined;
}

function state() {
  return (globalThis.aetheraBackupSettle ??= { watching: false, timer: null, passes: new Map() });
}

/**
 * Settles what is open for one node's backups. Says whether something is
 * still open there. One pass per node at a time: a second call while one runs
 * gets that one's answer.
 */
export function settleBackupsOf(nodeId: string): Promise<boolean> {
  const s = state();
  const running = s.passes.get(nodeId);
  if (running) return running;
  const pass = settle(nodeId)
    .catch((err) => {
      console.warn(`[backup-settle] Settling the backups of node ${nodeId} failed:`, err);
      return true;
    })
    .then((open) => {
      if (open) settleLater();
      return open;
    })
    .finally(() => s.passes.delete(nodeId));
  s.passes.set(nodeId, pass);
  return pass;
}

async function settle(nodeId: string): Promise<boolean> {
  await connectDB();
  // Restore copies its runner has removed by now (it does after a day): no longer listed.
  await RestoreCopyModel.deleteMany({ host: nodeId, createdAt: { $lt: new Date(Date.now() - RESTORE_COPY_SWEPT_MS) } }).catch(
    (err) => console.warn(`[backup-settle] Could not forget the old restore copies of node ${nodeId}:`, err),
  );
  const servers = await ServerModel.find({ host: nodeId }).select("_id restoringSince").lean();
  const serverIds = servers.map((s) => s._id);
  const claimed = servers.filter((s) => s.restoringSince && !drivenHere(String(s._id)));
  const flagged = await BackupModel.find({ serverId: { $in: serverIds }, saveOffIssued: true, status: { $in: ENDED } })
    .select("_id serverId")
    .lean();
  const left = await BackupModel.find({ host: nodeId, archiveLeft: true }).select("_id serverId path").lean();
  if (claimed.length === 0 && flagged.length === 0 && left.length === 0) return false;

  // What runs there now: nothing is decided without it.
  let jobs: { restores: string[]; creates: string[] };
  try {
    jobs = await runningBackupJobs(nodeId);
  } catch (err) {
    if (!(err instanceof HostError && err.code === "HOST_UNREACHABLE")) {
      console.warn(`[backup-settle] Node ${nodeId} did not say which backup jobs run there:`, err);
    }
    return true;
  }

  let open = false;
  for (const server of claimed) {
    const id = String(server._id);
    if (jobs.restores.includes(id)) {
      open = true;
      continue;
    }
    if (await releaseLeftRestore(id, server.restoringSince!)) {
      console.warn(`[backup-settle] Server ${id}: the restore on node ${nodeId} has ended; the server is given free`);
    }
  }

  for (const backup of flagged) {
    if (await issueMinecraftSaveOn(String(backup.serverId))) {
      await BackupModel.updateOne({ _id: backup._id }, { $set: { saveOffIssued: false } });
    } else {
      open = true;
    }
  }

  const host = hostFor({ host: nodeId });
  for (const backup of left) {
    // Its job may still be writing it there.
    if (jobs.creates.includes(String(backup.serverId))) {
      open = true;
      continue;
    }
    try {
      await host.backups.remove(backup.path);
      await BackupModel.updateOne({ _id: backup._id }, { $unset: { archiveLeft: 1 } });
    } catch (err) {
      console.warn(`[backup-settle] Could not remove what a failed backup left on node ${nodeId}:`, err);
      open = true;
    }
  }
  return open;
}

/**
 * Settles every node with something open, again after a little while as long
 * as something is: a node that is away is settled when it connects. What is
 * open for a node that is gone (revoked or deleted) is let go of.
 */
export function settleLater(): void {
  const s = state();
  if (s.timer) return;
  s.timer = setTimeout(() => {
    void settleAll()
      .catch((err) => {
        console.warn("[backup-settle] Settling the nodes' backups failed:", err);
        return true;
      })
      .then((open) => {
        s.timer = null;
        if (open) settleLater();
      });
  }, settleTiming.retryMs);
  s.timer.unref?.();
}

async function settleAll(): Promise<boolean> {
  await connectDB();
  const onNode = { host: { $nin: [null, LOCAL_HOST_ID] } };
  const claimedOn = await ServerModel.distinct("host", { ...onNode, restoringSince: { $ne: null } });
  const flaggedServers = await BackupModel.distinct("serverId", { saveOffIssued: true, status: { $in: ENDED } });
  const flaggedOn = flaggedServers.length
    ? await ServerModel.distinct("host", { ...onNode, _id: { $in: flaggedServers } })
    : [];
  const leftOn = await BackupModel.distinct("host", { ...onNode, archiveLeft: true });
  const nodeIds = [...new Set([...claimedOn, ...flaggedOn, ...leftOn].map(String))];
  if (nodeIds.length === 0) return false;

  const active = new Set(
    (await NodeModel.find({ _id: { $in: nodeIds }, state: "active" }).select("_id").lean()).map((n) => String(n._id)),
  );
  let open = false;
  for (const nodeId of nodeIds) {
    if (!active.has(nodeId)) {
      await letGo(nodeId);
      continue;
    }
    if (!isOnline(nodeId)) {
      open = true;
      continue;
    }
    if (await settleBackupsOf(nodeId)) open = true;
  }
  return open;
}

/** A node that is gone runs nothing any more, and nothing of it can be removed. */
async function letGo(nodeId: string): Promise<void> {
  const servers = (await ServerModel.find({ host: nodeId }).select("_id").lean()).map((s) => s._id);
  await ServerModel.updateMany({ _id: { $in: servers }, restoringSince: { $ne: null } }, { $unset: { restoringSince: 1 } });
  await BackupModel.updateMany({ serverId: { $in: servers }, saveOffIssued: true, status: { $in: ENDED } }, { $set: { saveOffIssued: false } });
  await BackupModel.updateMany({ host: nodeId, archiveLeft: true }, { $unset: { archiveLeft: 1 } });
}

/** Settles a node's backups whenever its runner connects anew. Safe to call more than once. */
export function watchNodeBackups(): void {
  const s = state();
  if (s.watching) return;
  s.watching = true;
  onNodeConnected((nodeId) => settleBackupsOf(nodeId).then(() => {}), { roles: ["servers"] });
}
