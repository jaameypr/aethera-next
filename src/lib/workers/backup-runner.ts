import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel, type AsyncJobType } from "@/lib/db/models/async-job";
import { BackupModel, type BackupComponent } from "@/lib/db/models/backup";
import { logAction } from "@/lib/services/project.service";
import { ServerModel } from "@/lib/db/models/server";
import { sendServerEventToDiscordModule } from "@/lib/services/discord-module.service";
import { issueMinecraftSaveOn } from "@/lib/services/minecraft-saves";
import { hostFor, localBackupPath, recordPath, type BackupPlace } from "@/lib/hosts";
import { copyForRestore } from "@/lib/services/backup-copy";
import { sanitizeBackupFilename } from "@/lib/utils/backup-paths";
import {
  assertContainerStopped,
  releaseAllRestores,
  releaseRestore,
} from "@/lib/services/server-restore";
import type { BackupJob, BackupJobResult, BackupProgress } from "@/host/types";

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
): Promise<void> {
  await connectDB();

  // Add the worker's fields to the payload the job was created with. Replacing
  // it would drop what recordResult() and finalizeJob() read from there: the
  // backup a create job has to mark as finished, the user an import belongs
  // to, the ids a restore is logged with.
  const update: Record<string, unknown> = { status: "running", message: "Starting…" };
  for (const [key, value] of Object.entries(workerPayload)) {
    update[`payload.${key}`] = value;
  }
  await AsyncJobModel.findByIdAndUpdate(jobId, { $set: update });

  // Not awaited: whoever asked gets an answer while the job runs.
  void runJob(jobId, type, workerPayload);
}

async function runJob(
  jobId: string,
  type: AsyncJobType,
  workerPayload: Record<string, unknown>,
): Promise<void> {
  let failure: string | null = null;

  try {
    const { host: hostId, from, ...fields } = workerPayload;
    const targetId = typeof hostId === "string" ? hostId : undefined;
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
      const copy = await copyForRestore(from as BackupPlace, targetId, (percent) =>
        progress({ percent: Math.floor(percent / 2), message: COPYING }),
      );
      try {
        result = await host.backups.runJob({ type, ...fields, location: copy.location } as BackupJob, {
          onProgress: (p) => progress({ percent: 50 + Math.floor(p.percent / 2), message: p.message }),
        });
      } finally {
        await copy.remove();
      }
    } else {
      result = await host.backups.runJob({ type, ...fields } as BackupJob, { onProgress: progress });
    }
    await writes;

    await recordResult(jobId, type, result);
  } catch (err) {
    failure = messageOf(err);
    console.error(`[backup-runner] Job ${jobId} failed:`, failure);
    if (type === "backup:create") await removePartialArchive(workerPayload);
    await recordFailure(jobId, type, failure).catch((e) =>
      console.warn(`[backup-runner] Could not record the failure of job ${jobId}:`, e),
    );
  }

  if (type === "backup:create") {
    await afterCreate(jobId, failure).catch((e) =>
      console.warn("[backup-runner] Post-worker cleanup failed:", e),
    );
  }
  if (type === "backup:restore") {
    // The claim of restoreBackupViaWorker: the server may be started again.
    await releaseRestore(restoredServerId(workerPayload)).catch((e) =>
      console.warn("[backup-runner] Could not give the server free after the restore:", e),
    );
  }
}

/**
 * A create job that failed (or whose worker was ended) may have left half an
 * archive: it is removed, through the host, which takes only an archive in
 * its backup folder.
 */
async function removePartialArchive(workerPayload: Record<string, unknown>): Promise<void> {
  const { host: hostId, server, filename } = workerPayload as {
    host?: unknown;
    server?: { id?: unknown };
    filename?: unknown;
  };
  if (typeof server?.id !== "string" || typeof filename !== "string") return;
  try {
    const host = hostFor({ host: typeof hostId === "string" ? hostId : undefined });
    await host.backups.remove(`${server.id}/${filename}`);
  } catch (err) {
    console.warn("[backup-runner] Could not remove the archive of a failed backup:", messageOf(err));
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
      { status: "completed", path: recordPath(hostId, result.location), size: sizeOf(result.size) },
    );
    if (written.matchedCount !== 1) throw new Error("The backup this job was making is gone");
    jobResult = { backupId };
  } else if (result.type === "backup:import") {
    const storedFilename = sanitizeBackupFilename(result.storedFilename);
    const backup = await BackupModel.create({
      serverId: new mongoose.Types.ObjectId("000000000000000000000000"),
      name: storedFilename.replace(/\.(tar\.gz|tgz|zip)$/i, ""),
      filename: storedFilename,
      path: localBackupPath(result.location),
      size: sizeOf(result.size),
      components: COMPONENTS.filter((c) => result.components?.includes(c)),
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
}

function sizeOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

async function recordFailure(jobId: string, type: AsyncJobType, message: string): Promise<void> {
  await AsyncJobModel.findOneAndUpdate(
    { _id: jobId, status: { $in: ["pending", "running"] } },
    { status: "error", message, error: message },
  );

  // The backup a create job was making will not be finished by anyone: it
  // must not keep the server's one slot for a running backup.
  if (type === "backup:create") {
    await BackupModel.updateOne(
      { jobId, status: { $in: ["pending", "in_progress"] } },
      { status: "failed", errorMessage: message },
    );
  }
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
  if (backup.saveOffIssued) {
    await issueMinecraftSaveOn(server._id.toString());
    await BackupModel.findByIdAndUpdate(backup._id, { saveOffIssued: false });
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
// Post-completion helpers — audit logging for a finished job. We expose this
// so the GET /jobs/[id] route can trigger it lazily on first "done" read.
// ---------------------------------------------------------------------------

export async function finalizeJob(jobId: string): Promise<void> {
  await connectDB();
  const job = await AsyncJobModel.findById(jobId);
  if (!job || job.status !== "done" || job.result?.finalized) return;

  const type = job.type as AsyncJobType;
  const meta = job.payload as Record<string, unknown>;

  if (type === "backup:restore") {
    const { backupId, serverId, components, actorId } = meta as {
      backupId: string;
      serverId: string;
      components: string[];
      actorId: string;
    };
    const backup = await BackupModel.findById(backupId);
    const server = await ServerModel.findById(serverId);
    if (backup && server) {
      await logAction(server.projectKey, "BACKUP_RESTORED", actorId, {
        backupId,
        serverId,
        filename: backup.filename,
        components,
      });
    }
  } else if (type === "backup:create") {
    const { backupId, actorId, serverId, components } = meta as {
      backupId: string;
      actorId: string;
      serverId: string;
      components: string[];
    };
    const server = await ServerModel.findById(serverId);
    if (server) {
      await logAction(server.projectKey, "BACKUP_CREATED", actorId, {
        backupId,
        serverId,
        components,
      });
    }
  }

  await AsyncJobModel.findByIdAndUpdate(jobId, { "result.finalized": true });
}

// ---------------------------------------------------------------------------
// Startup cleanup — reset any jobs that were "running" when the server
// previously crashed/restarted (their worker processes are gone).
// ---------------------------------------------------------------------------

const RESTARTED = "Server restarted while backup was in progress";

export async function resetStuckJobs(): Promise<void> {
  await connectDB();

  // No restore of the process before is under way any more.
  await releaseAllRestores();

  const result = await AsyncJobModel.updateMany(
    { status: "running" },
    { status: "error", error: "Server restarted while job was in progress" },
  );
  if (result.modifiedCount > 0) {
    console.warn(`[backup-runner] Reset ${result.modifiedCount} stuck job(s) to error status`);
  }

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
  const stuckWithSaveOff = await BackupModel.find({
    saveOffIssued: true,
    status: { $in: ["pending", "in_progress"] },
  });

  for (const backup of stuckWithSaveOff) {
    await issueMinecraftSaveOn(backup.serverId.toString());
    const update: Record<string, unknown> = { saveOffIssued: false };
    if (backup.strategy === "sync") {
      update.status = "failed";
      update.errorMessage = RESTARTED;
    }
    await BackupModel.findByIdAndUpdate(backup._id, update);
    console.warn(
      `[backup-runner] Restored saves for server ${backup.serverId} ` +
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
}
