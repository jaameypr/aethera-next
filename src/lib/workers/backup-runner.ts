import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel, type AsyncJobType } from "@/lib/db/models/async-job";
import { BackupModel, type BackupComponent, type BackupStatus } from "@/lib/db/models/backup";
import { logAction } from "@/lib/services/project.service";
import { ServerModel } from "@/lib/db/models/server";
import { sendServerEventToDiscordModule } from "@/lib/services/discord-module.service";
import { issueMinecraftSaveOn } from "@/lib/services/minecraft-saves";
import {
  hostFor,
  isLocalHost,
  LOCAL_HOST_ID,
  localBackupPath,
  panelStore,
  placeLocation,
  recordPath,
  type BackupPlace,
} from "@/lib/hosts";
import { HostError } from "@/host/errors";
import { RESTORE_NO_ROOM_TEXT } from "@/host/rules/restore-room";
import { NO_DISK_ROOM, NODE_NO_DISK_ROOM } from "@/host/rules/room-figures";
import { assertArchiveUnchanged, checksumOf, copyForRestore } from "@/lib/services/backup-copy";
import { isSha256Hex } from "@/lib/utils/backup-checksum";
import { sanitizeBackupFilename } from "@/lib/utils/backup-paths";
import { failureForLog } from "@/lib/utils/failure-text";
import {
  assertContainerStopped,
  leaveRestoreToNode,
  NODE_AWAY_RESTORING,
  releaseAllRestores,
  releaseRestore,
} from "@/lib/services/server-restore";
import type { BackupJob, BackupJobResult, BackupProgress } from "@/host/types";
import { settleLater } from "@/lib/services/backup-settle";

// ---------------------------------------------------------------------------
// Backup jobs run on the host of the server or archive they are about, in a
// process of their own (the host's backup worker). The host reports how far a
// job is and what came of it; this module is the only one that writes that
// down: the AsyncJob the browser polls, and the Backup record.
//
// The worker script itself is the host's business (AETHERA_WORKER_SCRIPT, see
// the host's backup jobs).
// ---------------------------------------------------------------------------

const COMPONENTS: readonly BackupComponent[] = ["world", "config", "mods", "plugins", "datapacks"];

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether a failure is the host's not being reachable (a node that is away). */
function unreachable(err: unknown): boolean {
  return err instanceof HostError && err.code === "HOST_UNREACHABLE";
}

/** Whether a host refused something for want of room on its disk. */
function noRoom(err: unknown): boolean {
  return err instanceof HostError && (err.reason === NO_DISK_ROOM || err.reason === NODE_NO_DISK_ROOM);
}

const NODE_AWAY_COPYING =
  "The node could not be reached while the backup was copied to it. Nothing was restored.";
const PANEL_STOPPED_RESTORING =
  "The panel stopped during the restore on the node. The world may be partly restored: the restore may go on there. " +
  "The server cannot be started until the node says the restore has ended.";

// ---------------------------------------------------------------------------
// Dispatch — fire-and-forget.
// ---------------------------------------------------------------------------

/**
 * Starts a job on its host and returns once it is under way.
 *
 * `workerPayload` is what the host needs to know: the server and the archive
 * as the host names them, never a path on its disk. `host` in it says which
 * host; without it the job runs on the local one. A restore whose archive is
 * on another host names it as `from` (its host and place there) instead of a
 * `location`: the archive is copied to the server's host first.
 */
export async function dispatchBackupJob(
  jobId: string,
  type: AsyncJobType,
  workerPayload: Record<string, unknown>,
  options: JobOptions = {},
): Promise<void> {
  await connectDB();

  // Add the worker's fields to the payload the job was created with. Replacing
  // it would drop what recordResult() reads from there: the backup a create
  // job has to mark as finished, the user an import belongs to, the ids a
  // backup made or restored is logged with.
  const update: Record<string, unknown> = { status: "running", message: "Starting…" };
  for (const [key, value] of Object.entries(workerPayload)) {
    update[`payload.${key}`] = value;
  }
  await AsyncJobModel.findByIdAndUpdate(jobId, { $set: update });

  // Not awaited: whoever asked gets an answer while the job runs.
  void runJob(jobId, type, workerPayload, options);
}

export interface JobOptions {
  /** Called once a restore's copy has ended (copied or not), or the job without one. */
  copyDone?: () => void;
  /**
   * Called once the job has ended, after what came of it was written down:
   * done or failed. A failure of its own is only logged.
   */
  ended?: () => void | Promise<void>;
  /**
   * For a restore: the checksum the backup's record keeps. The archive is
   * checked against it before anything is unpacked (a copy as it is made).
   * None for a record of before: nothing is checked.
   */
  sha256?: string;
}

async function runJob(
  jobId: string,
  type: AsyncJobType,
  workerPayload: Record<string, unknown>,
  options: JobOptions = {},
): Promise<void> {
  try {
    await runJobOnce(jobId, type, workerPayload, options);
  } finally {
    options.copyDone?.();
    if (options.ended) {
      await Promise.resolve()
        .then(options.ended)
        .catch((err) => console.warn(`[backup-runner] What follows the end of job ${jobId} failed:`, err));
    }
  }
}

async function runJobOnce(
  jobId: string,
  type: AsyncJobType,
  workerPayload: Record<string, unknown>,
  options: JobOptions,
): Promise<void> {
  let failure: string | null = null;
  // Whether a restore was sent to its host: from then on, it may write into the server's folder.
  let restoreSent = false;
  const { host: hostId } = workerPayload;
  const targetId = typeof hostId === "string" ? hostId : undefined;
  const onNode = !isLocalHost({ host: targetId });
  let leftToNode = false;
  let restoreSettled = false;
  // A restore's claim is given back (or left to the node) before the job
  // reads as ended: whoever sees it done or failed may start the server.
  const settleRestore = async () => {
    if (type !== "backup:restore" || restoreSettled) return;
    restoreSettled = true;
    if (leftToNode) {
      leaveRestoreToNode(restoredServerId(workerPayload));
      settleLater();
    } else {
      // The claim of restoreBackupViaWorker: the server may be started again.
      await releaseRestore(restoredServerId(workerPayload)).catch((e) =>
        console.warn("[backup-runner] Could not give the server free after the restore:", e),
      );
    }
  };

  try {
    const fields = { ...workerPayload };
    const from = fields.from;
    delete fields.host;
    delete fields.from;
    const host = hostFor({ host: targetId });

    // A restore writes into the folder the game uses: not while its container
    // runs (it may have been started from outside the panel since).
    if (type === "backup:restore") {
      const server = await ServerModel.findById(restoredServerId(workerPayload))
        .select("host containerId")
        .lean();
      if (!server) throw new Error("Server not found");
      await assertContainerStopped(server);
    }

    // One write after the other, so that the last word on the job is the last
    // one written.
    let writes: Promise<unknown> = Promise.resolve();
    const progress = ({ percent, message }: BackupProgress) => {
      writes = writes
        .then(() => AsyncJobModel.updateOne({ _id: jobId, status: "running" }, { progress: percent, message }))
        .catch(() => {});
    };

    let result: BackupJobResult;
    if (type === "backup:restore" && from) {
      // The first half of the way is the copy, the second the restore.
      let copy;
      try {
        copy = await copyForRestore(
          from as BackupPlace,
          targetId,
          (percent) => progress({ percent: Math.floor(percent / 2), message: COPYING }),
          options.sha256,
          restoredServerId(workerPayload),
        );
      } finally {
        options.copyDone?.();
      }
      try {
        restoreSent = true;
        result = await host.backups.runJob({ type, ...fields, location: copy.location } as BackupJob, {
          onProgress: (p) => progress({ percent: 50 + Math.floor(p.percent / 2), message: p.message }),
        });
      } finally {
        await copy.remove();
      }
    } else {
      if (type === "backup:restore") {
        // The archive on the server's host, as that host hashes it: nothing
        // is unpacked from one that is not the one that was made.
        await assertArchiveUnchanged(
          { ...(targetId ? { host: targetId } : {}), location: String(fields.location) },
          options.sha256,
        );
      }
      restoreSent = type === "backup:restore";
      result = await host.backups.runJob({ type, ...fields } as BackupJob, { onProgress: progress });
    }
    await writes;

    await settleRestore();
    await recordResult(jobId, type, result);
  } catch (err) {
    failure = messageOf(err);
    if (type === "backup:restore" && onNode && unreachable(err)) {
      // The restore may go on there, and the node holds the server back
      // until it has ended; so does the panel (backup-settle gives it free).
      leftToNode = restoreSent;
      if (restoreSent) failure = NODE_AWAY_RESTORING;
      else if (workerPayload.from) failure = NODE_AWAY_COPYING;
    } else if (type === "backup:restore" && !restoreSent && noRoom(err)) {
      // The copy beside the server did not fit: to the user the same as a
      // restore that does not, in the words the pages know.
      failure = RESTORE_NO_ROOM_TEXT;
    }
    console.error(`[backup-runner] Job ${jobId} failed:`, failure);
    if (type === "backup:create" && !(await removePartialArchive(workerPayload)) && onNode) {
      // What the job made there may be finished anyway: removed when the node is back.
      await BackupModel.updateOne({ jobId }, { $set: { archiveLeft: true } }).catch(() => {});
      settleLater();
    }
    await settleRestore();
    await recordFailure(jobId, type, failure).catch((e) =>
      console.warn(`[backup-runner] Could not record the failure of job ${jobId}:`, e),
    );
    await logJobFailed(jobId, type, failure);
  }

  if (type === "backup:create") {
    await afterCreate(jobId, failure).catch((e) =>
      console.warn("[backup-runner] Post-worker cleanup failed:", e),
    );
  }
}

/**
 * A create job that failed (or whose worker was ended) may have left half an
 * archive: it is removed, through the host, which takes only an archive in
 * its backup folder. Says whether it is gone (or there was none to name).
 */
async function removePartialArchive(workerPayload: Record<string, unknown>): Promise<boolean> {
  const { host: hostId, server, filename } = workerPayload as {
    host?: unknown;
    server?: { id?: unknown };
    filename?: unknown;
  };
  if (typeof server?.id !== "string" || typeof filename !== "string") return true;
  try {
    const host = hostFor({ host: typeof hostId === "string" ? hostId : undefined });
    await host.backups.remove(`${server.id}/${filename}`);
    return true;
  } catch (err) {
    console.warn("[backup-runner] Could not remove the archive of a failed backup:", messageOf(err));
    return false;
  }
}

const COPYING = "Copying the backup to the server's host…";
const ANOTHER_JOB = "The host answered another job than it was asked for";

function restoredServerId(workerPayload: Record<string, unknown>): string {
  return String((workerPayload.server as { id?: unknown } | undefined)?.id);
}

/**
 * Whether what a host reports fits the job it was given: of the same type,
 * and for a backup made, the archive it was asked for (a job without a file
 * name of its own fits no archive). Throws when not.
 */
export function assertResultFits(type: AsyncJobType, meta: Record<string, unknown>, result: BackupJobResult): void {
  if (result.type !== type) throw new Error(ANOTHER_JOB);
  if (result.type === "backup:create") {
    const server = meta.server as { id?: unknown } | undefined;
    if (
      typeof server?.id !== "string" ||
      typeof meta.filename !== "string" ||
      result.location !== `${server.id}/${meta.filename}`
    ) {
      throw new Error("The host reported another archive than it was asked for");
    }
  }
}

/** Writes down what a finished job produced. What a host reports is checked, not trusted. */
async function recordResult(jobId: string, type: AsyncJobType, result: BackupJobResult): Promise<void> {
  const job = await AsyncJobModel.findById(jobId).lean();
  const meta = (job?.payload ?? {}) as Record<string, unknown>;
  let jobResult: Record<string, unknown> = {};
  assertResultFits(type, meta, result);

  if (result.type === "backup:create") {
    const backupId = String(meta.backupId);
    const hostId = typeof meta.host === "string" ? meta.host : undefined;
    // Only the record this job was made for, on the host it ran on.
    const written = await BackupModel.updateOne(
      { _id: backupId, jobId, host: hostId ?? null },
      {
        status: "completed",
        path: recordPath(hostId, result.location),
        size: sizeOf(result.size),
        // As the host hashed the archive while it wrote it; a host of before says none.
        ...(isSha256Hex(result.sha256) ? { sha256: result.sha256 } : {}),
      },
    );
    if (written.matchedCount !== 1) throw new Error("The backup this job was making is gone");
    jobResult = { backupId };
  } else if (result.type === "backup:import") {
    const storedFilename = sanitizeBackupFilename(result.storedFilename);
    const sha256 = await checksumOf({ location: result.location });
    const backup = await BackupModel.create({
      serverId: new mongoose.Types.ObjectId("000000000000000000000000"),
      name: storedFilename.replace(/\.(tar\.gz|tgz|zip)$/i, ""),
      filename: storedFilename,
      path: localBackupPath(result.location),
      size: sizeOf(result.size),
      components: COMPONENTS.filter((c) => result.components?.includes(c)),
      ...(sha256 ? { sha256 } : {}),
      status: "completed",
      strategy: "import",
      createdBy: new mongoose.Types.ObjectId(String(meta.actorId)),
    });
    jobResult = { backupId: backup._id.toString() };
  }

  await AsyncJobModel.findByIdAndUpdate(jobId, {
    status: "done",
    progress: 100,
    message: "Done",
    result: jobResult,
  });
  // A job ends done only here: it is logged once.
  await logJobDone(jobId, type, meta);
}

/**
 * A backup made, or one or an uploaded world restored, goes into the log of
 * its server's project: who, which server, which backup and what of it. A log
 * that cannot be written changes nothing of the job.
 */
async function logJobDone(jobId: string, type: AsyncJobType, meta: Record<string, unknown>): Promise<void> {
  if (type !== "backup:create" && type !== "backup:restore") return;
  try {
    const serverId = String(meta.serverId);
    const server = await ServerModel.findById(serverId).select("projectKey").lean();
    if (!server) return;
    const actorId = String(meta.actorId);
    if (type === "backup:create") {
      await logAction(server.projectKey, "BACKUP_CREATED", actorId, {
        backupId: meta.backupId,
        serverId,
        components: meta.components,
        ...(typeof meta.reason === "string" ? { reason: meta.reason } : {}),
      });
    } else if (typeof meta.uploadId === "string") {
      await logAction(server.projectKey, "BACKUP_RESTORED", actorId, {
        serverId,
        components: meta.components,
        uploadId: meta.uploadId,
        source: "world uploaded",
      });
    } else {
      const backup = await BackupModel.findById(String(meta.backupId)).select("filename").lean();
      await logAction(server.projectKey, "BACKUP_RESTORED", actorId, {
        backupId: meta.backupId,
        serverId,
        ...(backup ? { filename: backup.filename } : {}),
        components: meta.components,
      });
    }
  } catch (err) {
    console.warn(`[backup-runner] Could not log job ${jobId} in the project's activity:`, messageOf(err));
  }
}

/**
 * A backup the worker failed to make goes into the log of its server's
 * project as failed, with why, as one that was made goes in as created: who,
 * which server, which backup and what of it. One made before an update is
 * logged as failed by the update, which stops for it (server.service), with
 * the same why: not twice. A log that cannot be written changes nothing of
 * the job.
 */
async function logJobFailed(jobId: string, type: AsyncJobType, failure: string): Promise<void> {
  if (type !== "backup:create") return;
  try {
    const job = await AsyncJobModel.findById(jobId).select("payload").lean();
    const meta = (job?.payload ?? {}) as Record<string, unknown>;
    if (meta.reason === PRE_UPDATE) return;
    const serverId = String(meta.serverId);
    const server = await ServerModel.findById(serverId).select("projectKey").lean();
    if (!server) return;
    await logAction(server.projectKey, "BACKUP_FAILED", String(meta.actorId), {
      backupId: meta.backupId,
      serverId,
      components: meta.components,
      ...(typeof meta.reason === "string" ? { reason: meta.reason } : {}),
      // Every member of the project reads the log: no host paths in it.
      error: failureForLog(failure),
    });
  } catch (err) {
    console.warn(`[backup-runner] Could not log job ${jobId} in the project's activity:`, messageOf(err));
  }
}

/** The reason of a backup made before an update (server.service). */
const PRE_UPDATE = "pre-update";

function sizeOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

async function recordFailure(jobId: string, type: AsyncJobType, message: string): Promise<void> {
  // The backup a create job was making will not be finished by anyone: it
  // must not keep the server's one slot for a running backup. Before the job:
  // a page that follows it reads the backups once it has ended.
  if (type === "backup:create") {
    await BackupModel.updateOne(
      { jobId, status: { $in: ["pending", "in_progress"] } },
      { status: "failed", errorMessage: message },
    );
  }

  await AsyncJobModel.findOneAndUpdate(
    { _id: jobId, status: { $in: ["pending", "running"] } },
    { status: "error", message, error: message },
  );
}

/**
 * For backup:create jobs, re-enable Minecraft saves (if they were disabled)
 * and send a Discord notification on completion or failure.
 * Look up the backup by jobId (set when the backup record is created) to get
 * the server context.
 */
async function afterCreate(jobId: string, failure: string | null): Promise<void> {
  const backup = await BackupModel.findOne({ jobId });
  if (!backup) return;
  const server = await ServerModel.findById(backup.serverId);
  if (!server) return;

  // Re-enable auto-save if save-off was issued before the worker started.
  // The mark stays until save-on got through: sent again later otherwise.
  if (backup.saveOffIssued) {
    if (await issueMinecraftSaveOn(server._id.toString())) {
      await BackupModel.findByIdAndUpdate(backup._id, { saveOffIssued: false });
    } else if (!isLocalHost(server)) {
      settleLater();
    }
  }

  const details = failure
    ? `Backup failed: ${failure}`
    : `Backup "${backup.filename}" completed successfully.`;
  await sendServerEventToDiscordModule(
    server._id.toString(),
    failure ? "BACKUP_FAILED" : "BACKUP_COMPLETED",
    server.name,
    details,
  );
}

// ---------------------------------------------------------------------------
// Startup cleanup — reset any jobs that were "running" when the server
// previously crashed/restarted (their worker processes are gone).
// ---------------------------------------------------------------------------

const RESTARTED = "Server restarted while backup was in progress";
const NEVER_STARTED = "The panel restarted before the job started. Nothing was done.";
const HAND_OVER_STOPPED = "The panel restarted while the file was put in place. The upload can be finished again.";
/** A hand-over whose staged file is gone: it was put in place, or refused for good, just before the panel stopped. */
export const HAND_OVER_UNKNOWN =
  "The panel restarted just as the file was put in place, and the upload is gone. " +
  "Look in the server's files whether it is there; upload it again if it is not.";
const HAND_OVER_UNKNOWN_CODE = "HAND_OVER_UNKNOWN";

/**
 * When this process started. A job is started by the process that made it,
 * right after it was made; one made before was made by a panel that is gone.
 */
function processStart(): Date {
  return new Date(Date.now() - process.uptime() * 1000);
}

/**
 * Up to v1.2.0 the dispatch replaced a job's payload, so the worker never
 * found the backup it was making: its job ended "done" with the archive
 * whole, but the record stayed "in progress" (size 0), and a restart marked
 * it failed (RESTARTED). Such a record on this machine is completed here when
 * its job is a create that is done and its archive is there in the backup
 * folder, not empty. No checksum is made for it (an archive can be gigabytes): it
 * is a backup of before, which has none. Anything else is left as it is.
 */
async function repairBackupsLeftUnfinished(): Promise<void> {
  const records = await BackupModel.find({
    strategy: "sync",
    host: { $in: [null, LOCAL_HOST_ID] },
    jobId: { $type: "string" },
    $or: [{ status: "in_progress" }, { status: "failed", errorMessage: RESTARTED }],
  })
    .select("_id status path jobId")
    .lean<{ _id: mongoose.Types.ObjectId; status: BackupStatus; path: string; jobId: string }[]>();
  let repaired = 0;
  for (const backup of records) {
    try {
      if (await repairBackupLeftUnfinished(backup)) repaired++;
    } catch (err) {
      console.error(`[backup-runner] Could not look at backup ${backup._id} that may be left unfinished:`, err);
    }
  }
  if (repaired > 0) {
    console.warn(`[backup-runner] Repaired ${repaired} backup(s) that v1.2 and earlier left unfinished`);
  }
}

async function repairBackupLeftUnfinished(backup: {
  _id: mongoose.Types.ObjectId;
  status: BackupStatus;
  path: string;
  jobId: string;
}): Promise<boolean> {
  // The link is the record's jobId: the job's payload names no backup.
  if (!/^[0-9a-f]{24}$/i.test(backup.jobId)) return false;
  const job = await AsyncJobModel.findById(backup.jobId).select("type status").lean();
  if (job?.type !== "backup:create" || job.status !== "done") return false;
  let location: string;
  try {
    location = placeLocation(LOCAL_HOST_ID, backup.path);
  } catch {
    // Not in the backup folder: nothing reads it, and it stays as it is.
    return false;
  }
  // Asked of the host the archive is on, as every other reader does.
  const size = await hostFor({ host: LOCAL_HOST_ID }).backups.size(location);
  if (size === null || size <= 0) return false;
  // Only while the record is as it was read.
  const done = await BackupModel.updateOne(
    {
      _id: backup._id,
      status: backup.status,
      path: backup.path,
      ...(backup.status === "failed" ? { errorMessage: RESTARTED } : {}),
    },
    { $set: { status: "completed", size }, $unset: { errorMessage: 1 } },
  );
  return done.modifiedCount === 1;
}

/**
 * Whether the upload a hand-over's job names is gone from the panel's store:
 * a finish of it would find nothing. One the job does not name, or that
 * cannot be looked for, is not gone: the browser may try.
 */
async function stagedGone(payload: unknown): Promise<boolean> {
  const { actorId, uploadId } = (payload ?? {}) as { actorId?: unknown; uploadId?: unknown };
  if (typeof actorId !== "string" || typeof uploadId !== "string") return false;
  try {
    return (await panelStore().pieceUploads.get(actorId, uploadId)) === null;
  } catch (err) {
    console.warn(`[backup-runner] Could not look for the upload ${uploadId} of a hand-over the panel stopped in:`, err);
    return false;
  }
}

/**
 * The hand-overs of uploads the panel stopped in end in an error. One whose
 * staged file is still there may be finished again: the browser finishes it
 * and starts a new one. One whose staged file is gone was put in place, or
 * refused for good, just before the panel stopped: another finish would find
 * nothing, so none is offered, and the user is told to look.
 */
async function resetHandOvers(): Promise<void> {
  const stuck = {
    type: "upload:finish" as const,
    $or: [{ status: "running" as const }, { status: "pending" as const, createdAt: { $lt: processStart() } }],
  };
  const jobs = await AsyncJobModel.find(stuck).select("_id payload").lean();
  for (const job of jobs) {
    const gone = await stagedGone(job.payload);
    await AsyncJobModel.updateOne(
      { _id: job._id, ...stuck },
      gone
        ? { status: "error", error: HAND_OVER_UNKNOWN, result: { canRetry: false, code: HAND_OVER_UNKNOWN_CODE } }
        : { status: "error", error: HAND_OVER_STOPPED, result: { canRetry: true } },
    );
  }
}

export async function resetStuckJobs(): Promise<void> {
  await connectDB();

  // Before anything below marks a backup failed. Never in the way of the rest.
  try {
    await repairBackupsLeftUnfinished();
  } catch (err) {
    console.error("[backup-runner] Repairing backups left unfinished failed:", err);
  }

  // The hand-overs of uploads the panel stopped in. Never in the way of the
  // rest: one left running is ended below as any running job is.
  try {
    await resetHandOvers();
  } catch (err) {
    console.error("[backup-runner] Resetting the hand-overs of uploads failed:", err);
  }

  // A job that waited to be started when the panel stopped: nobody starts it
  // any more, and left "pending" it would hold every update back (it counts
  // as work in flight). Not one made since this process started: that one is
  // this panel's own. What it held is given back below (a restore's claim on
  // its server, a backup's record and save-off mark).
  const waiting = await AsyncJobModel.updateMany(
    { status: "pending", createdAt: { $lt: processStart() } },
    { status: "error", error: NEVER_STARTED },
  );
  if (waiting.modifiedCount > 0) {
    console.warn(`[backup-runner] ${waiting.modifiedCount} job(s) were never started; set to error status`);
  }

  // No restore of the process before is under way any more on this
  // machine; one on a node may be, and its server stays held back.
  await releaseAllRestores();

  // A restore on a node: said as it is, what the node has written may be.
  const onNode = { "payload.host": { $exists: true, $nin: [null, LOCAL_HOST_ID] } };
  await AsyncJobModel.updateMany(
    { status: "running", type: "backup:restore", ...onNode, message: COPYING },
    { status: "error", error: "The panel stopped while the backup was copied to the node. Nothing was restored." },
  );
  await AsyncJobModel.updateMany(
    { status: "running", type: "backup:restore", ...onNode },
    { status: "error", error: PANEL_STOPPED_RESTORING },
  );
  const result = await AsyncJobModel.updateMany(
    { status: "running" },
    { status: "error", error: "Server restarted while job was in progress" },
  );
  if (result.modifiedCount > 0) {
    console.warn(`[backup-runner] Reset ${result.modifiedCount} stuck job(s) to error status`);
  }

  // A backup a node was making: its job may go on there and finish the
  // archive the record will not name. Removed when the node is back.
  await BackupModel.updateMany(
    { strategy: "sync", status: { $in: ["pending", "in_progress"] }, host: { $exists: true, $nin: [null, LOCAL_HOST_ID] } },
    { $set: { archiveLeft: true } },
  );

  // Re-enable Minecraft saves for any backup where save-off was issued but
  // Aethera crashed before save-on could be sent.
  //
  // Worker-path (strategy:"sync") backups: nobody is left to report what came
  // of the worker's job after a restart, so we mark these failed and restore
  // saves.
  //
  // Async-path (strategy:"async") backups: the Java module may still be running
  // and will call back when done. We re-enable saves immediately (safest for the
  // running server) and clear the flag; the callback will complete the record.
  //
  // A backup whose job ended but whose save-on did not get through (its node
  // was away) keeps its mark as well: save-on is sent now, and again when
  // its node is back while it does not get through.
  const stuckWithSaveOff = await BackupModel.find({ saveOffIssued: true });

  let open = false;
  for (const backup of stuckWithSaveOff) {
    const through = await issueMinecraftSaveOn(backup.serverId.toString());
    const update: Record<string, unknown> = {};
    if (through) update.saveOffIssued = false;
    else open = true;
    if (backup.strategy === "sync" && (backup.status === "pending" || backup.status === "in_progress")) {
      update.status = "failed";
      update.errorMessage = RESTARTED;
    }
    if (Object.keys(update).length) await BackupModel.findByIdAndUpdate(backup._id, update);
    console.warn(
      `[backup-runner] ${through ? "Restored" : "Could not yet restore"} saves for server ${backup.serverId} ` +
        `(backup ${backup._id}, strategy:${backup.strategy})`,
    );
  }

  // The same goes for a worker-path backup of a server that was stopped: its
  // job is gone, and left "in progress" it would keep the server's one slot
  // for a running backup forever.
  const abandoned = await BackupModel.updateMany(
    { strategy: "sync", status: { $in: ["pending", "in_progress"] } },
    { status: "failed", errorMessage: RESTARTED },
  );
  if (abandoned.modifiedCount > 0) {
    console.warn(`[backup-runner] Marked ${abandoned.modifiedCount} abandoned backup(s) as failed`);
  }

  // What nodes still hold open (a restore under way there, an archive
  // left): settled as soon as they are there.
  const held = await ServerModel.exists({ restoringSince: { $ne: null } });
  const left = await BackupModel.exists({ archiveLeft: true });
  if (open || held || left) settleLater();
}
