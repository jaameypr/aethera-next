import "server-only";

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import mongoose, { type HydratedDocument } from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { InstalledModuleModel } from "@/lib/db/models/installed-module";
import { BackupModel, type IBackup, type BackupComponent } from "@/lib/db/models/backup";
import { AsyncJobModel, type IAsyncJob } from "@/lib/db/models/async-job";
import { ServerModel } from "@/lib/db/models/server";
import { createBackup as createSyncBackup, assertBackupQuota } from "@/lib/services/backup.service";
import { uploadBackupToShare, isPaperviewReady } from "@/lib/services/paperview.service";
import {
  LOCAL_HOST_ID,
  backupLocation,
  hostFor,
  isLocalHost,
  localBackupDir,
  localBackupPath,
  readablePlace,
  recordPath,
  serverRef,
  type BackupPlace,
} from "@/lib/hosts";
import { logAction } from "@/lib/services/project.service";
import { dispatchBackupJob } from "@/lib/workers/backup-runner";
import { claimRestore, releaseRestore } from "@/lib/services/server-restore";
import { HttpError, badRequest, conflict, unauthorized } from "@/lib/api/errors";
import { assertHostReachable } from "@/lib/nodes/server-guards";
import {
  assertRestorable,
  checkedArchive,
  checkedPieces,
  holdRestoreCopy,
  needsCopy,
  readInOrder,
  RestoreSourceMoved,
  restoreSource,
  stillTheSource,
} from "@/lib/services/backup-copy";
import { isInsideDir } from "@/lib/utils/backup-paths";
import { SHARE_RUNNING, SHARE_RUNNING_CODE } from "@/lib/utils/backup-share";
import { sendServerEventToDiscordModule } from "@/lib/services/discord-module.service";
import { issueMinecraftSaveOff, issueMinecraftSaveOn } from "@/lib/services/minecraft-saves";
import { assertNotMoving } from "@/lib/services/server-move-gate";

/* ------------------------------------------------------------------ */
/*  Capabilities — what the system can do based on installed modules   */
/* ------------------------------------------------------------------ */

export interface BackupCapabilities {
  async: boolean;
  sharing: boolean;
}

export async function getBackupCapabilities(): Promise<BackupCapabilities> {
  await connectDB();

  const [asyncMod, paperviewReady] = await Promise.all([
    InstalledModuleModel.findOne({
      moduleId: "async-backups",
      status: "running",
    }).lean(),
    isPaperviewReady(),
  ]);

  return {
    async: !!asyncMod,
    sharing: paperviewReady,
  };
}

/* ------------------------------------------------------------------ */
/*  Strategy — route backup creation to the right implementation      */
/* ------------------------------------------------------------------ */

export async function createBackupWithStrategy(
  serverId: string,
  components: BackupComponent[],
  actorId: string,
  /**
   * `reason`: why the backup is made, such as "pre-update". The backup runner
   * logs a backup the worker made as created with it; the module's are not.
   */
  opts: { bypassStateGuard?: boolean; reason?: string } = {},
): Promise<IBackup> {
  await connectDB();
  const where = await ServerModel.findById(serverId).select("host move").lean();
  // A server on its way to another host: its folder and backups are being copied.
  assertNotMoving(where);
  // A node's runner makes its backups, whatever modules the panel has: the
  // async-backups module works on the panel's machine only.
  const onNode = !!where && !isLocalHost(where);
  if (where && onNode) assertHostReachable(where);

  const caps = await getBackupCapabilities();

  if (caps.async && !onNode) {
    return createAsyncBackup(serverId, components, actorId, caps.sharing, opts.bypassStateGuard);
  }

  // Worker path: create backup off the main thread
  return createBackupViaWorker(serverId, components, actorId, caps.sharing, opts.bypassStateGuard, opts.reason);
}

/**
 * Sends save-on for a backup that turned auto-save off, and clears the
 * backup's mark only when it got through. While it did not, the mark stays:
 * the panel's start, and for a node the node's next connect, send it again
 * (backup-runner, backup-settle). Says whether it got through.
 */
async function saveOnAgain(serverId: string, backupId: mongoose.Types.ObjectId): Promise<boolean> {
  const through = await issueMinecraftSaveOn(serverId);
  if (through) await BackupModel.findByIdAndUpdate(backupId, { saveOffIssued: false });
  return through;
}

/* ------------------------------------------------------------------ */
/*  Async backup — delegate to the async-backups module               */
/* ------------------------------------------------------------------ */

async function createAsyncBackup(
  serverId: string,
  components: BackupComponent[],
  actorId: string,
  sharingAvailable: boolean,
  bypassStateGuard = false,
): Promise<IBackup> {
  await connectDB();

  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  // The module reaches the panel's machine only.
  if (!isLocalHost(server)) throw badRequest("The async-backups module makes backups only of servers on this machine");

  // Only allow backup from stable states — reject transitional ones.
  if (!bypassStateGuard && server.status !== "stopped" && server.status !== "running") {
    throw badRequest(
      `Cannot start a backup while the server is ${server.status}. ` +
        "Wait for the server to finish before triggering a backup.",
    );
  }

  await assertBackupQuota(server);

  const serverWasRunning = server.status === "running";

  // The module works on the data directory it is handed, so it is told the
  // name of the server's folder in it (handles legacy identifier-only naming).
  const dataFolder = await hostFor(server).serverDir.locate(serverRef(server));
  if (!dataFolder.exists) {
    throw badRequest(
      `Server data directory does not exist (${dataFolder.folder}). ` +
        "Ensure the server has been started at least once before creating a backup.",
    );
  }
  const serverDataIdentifier = dataFolder.folder;

  const asyncMod = await InstalledModuleModel.findOne({
    moduleId: "async-backups",
    status: "running",
  }).lean();

  if (!asyncMod?.internalUrl) {
    throw new Error("Async-backups module URL not available");
  }

  // Determine paperview URL if available
  let paperviewUrl: string | undefined;
  let paperviewApiKey: string | undefined;
  if (sharingAvailable) {
    const pvMod = await InstalledModuleModel.findOne({
      moduleId: "paperview",
      status: "running",
    }).lean();
    if (pvMod) {
      paperviewUrl = pvMod.internalUrl ?? undefined;
      paperviewApiKey = pvMod.config.find((c) => c.key === "__API_KEY")?.value;
    }
  }

  // Build a placeholder filename (the module will create the real file)
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const safeName = server.name.replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `${ts}-${safeName}.tar.gz`;

  // The module reports the outcome to an endpoint that has no session. This
  // token, sent back in the callback URL, is what authenticates that report.
  const callbackToken = randomBytes(32).toString("base64url");

  // Atomically claim the per-server backup slot.
  // The unique partial index on {serverId} (status in [pending, in_progress])
  // ensures only one active backup per server. An E11000 error becomes 409.
  let backup: IBackup;
  try {
    backup = await BackupModel.create({
      serverId: server._id,
      name: server.name,
      filename,
      path: localBackupPath(`${serverId}/${filename}`),
      size: 0,
      components,
      status: "pending",
      strategy: "async",
      saveOffIssued: false,
      callbackTokenHash: hashCallbackToken(callbackToken),
      createdBy: actorId,
    });
  } catch (err: unknown) {
    if ((err as { code?: number }).code === 11000) {
      throw conflict(
        "A backup is already in progress for this server. " +
          "Wait for it to complete or cancel it before starting a new one.",
      );
    }
    throw err;
  }

  // Disable auto-save and flush world data to disk before the backup reads files.
  // saveOffIssued is persisted immediately so startup recovery can re-enable
  // saves if Aethera crashes before the backup completes.
  let saveOffIssued = false;
  let dispatched = false;
  try {
    if (serverWasRunning) {
      await issueMinecraftSaveOff(serverId);
      saveOffIssued = true;
      await BackupModel.findByIdAndUpdate(backup._id, { saveOffIssued: true });
    }

    // Determine callback URL
    const baseUrl = process.env.AETHERA_INTERNAL_URL || "http://aethera-app:3000";
    const callbackUrl = `${baseUrl}/api/backups/callback?token=${callbackToken}`;

    // Send request to async module
    const res = await fetch(`${asyncMod.internalUrl}/api/backups/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        serverId: server._id.toString(),
        serverIdentifier: serverDataIdentifier,
        serverName: server.name,
        components,
        callbackUrl,
        backupId: backup._id.toString(),
        actorId,
        ...(paperviewUrl && paperviewApiKey
          ? { paperviewUrl, paperviewApiKey }
          : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Async backup request failed (${res.status}): ${body}`);
    }

    dispatched = true;
    const data = await res.json();

    // Store the job ID from the async module
    await BackupModel.findByIdAndUpdate(backup._id, {
      status: "in_progress",
      jobId: data.jobId,
    });

    await logAction(server.projectKey, "BACKUP_STARTED", actorId, {
      backupId: backup._id.toString(),
      serverId,
      strategy: "async",
      jobId: data.jobId,
    });

    return (await BackupModel.findById(backup._id).lean()) as IBackup;
  } catch (err) {
    // Re-enable saves if we disabled them but the backup was never dispatched.
    if (saveOffIssued && !dispatched) await saveOnAgain(serverId, backup._id);
    await BackupModel.findByIdAndUpdate(backup._id, {
      status: "failed",
      errorMessage: err instanceof Error ? err.message : "Unknown error",
    });
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/*  Callback — called by the async module when a job finishes         */
/* ------------------------------------------------------------------ */

function hashCallbackToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function callbackTokenMatches(token: string, storedHash: string): boolean {
  const given = Buffer.from(hashCallbackToken(token), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Record the outcome the async-backups module reports for a backup.
 *
 * The caller has no session, so `callbackToken` is the only proof that the
 * report comes from the module that was handed this job. A missing backup and
 * a wrong token get the same answer.
 */
export async function completeAsyncBackup(
  payload: {
    backupId: string;
    jobId: string;
    status: "completed" | "failed";
    filename?: string;
    size?: number;
    path?: string;
    error?: string;
    shareUrl?: string;
    shareId?: string;
  },
  callbackToken: string | null,
): Promise<IBackup> {
  await connectDB();

  const backup = mongoose.isValidObjectId(payload.backupId)
    ? await BackupModel.findById(payload.backupId).select("+callbackTokenHash")
    : null;
  if (
    !backup ||
    !backup.callbackTokenHash ||
    !callbackToken ||
    !callbackTokenMatches(callbackToken, backup.callbackTokenHash)
  ) {
    throw unauthorized("Invalid callback token");
  }

  if (payload.status !== "completed" && payload.status !== "failed") {
    throw badRequest("status must be 'completed' or 'failed'");
  }

  if (payload.status === "completed") {
    // Translate path from module's mount (/aethera/backups/...) to Aethera's backup dir.
    // The path is later read, shared and deleted, so it must stay inside that dir.
    let resolvedPath: string | undefined;
    if (payload.path) {
      const moduleBackupPrefix = "/aethera/backups/";
      resolvedPath = payload.path.startsWith(moduleBackupPrefix)
        ? path.join(localBackupDir(), payload.path.slice(moduleBackupPrefix.length))
        : payload.path;
      if (!isInsideDir(localBackupDir(), resolvedPath)) {
        throw badRequest("Backup path is outside the backup directory");
      }
    }

    backup.status = "completed";
    backup.filename = payload.filename ?? backup.filename;
    backup.size = payload.size ?? backup.size;
    if (resolvedPath) backup.path = resolvedPath;

    // The link is rendered as an href, so only web links are stored.
    if (payload.shareUrl && isHttpUrl(payload.shareUrl)) {
      backup.shareUrl = payload.shareUrl;
      if (payload.shareId) backup.shareId = payload.shareId;
    }
  } else {
    backup.status = "failed";
    backup.errorMessage = payload.error ?? "Unknown error";
  }

  // One report per backup: the token is spent.
  backup.callbackTokenHash = undefined;
  await backup.save();

  // Re-enable auto-save now that the backup outcome is persisted.
  // This runs for both success and failure so saves are never left disabled.
  if (backup.saveOffIssued && (await saveOnAgain(backup.serverId.toString(), backup._id))) {
    backup.saveOffIssued = false;
  }

  // The module says no checksum: it is worked out from the archive here, in
  // the background. The module's token is spent: an answer that waited for a
  // large archive would come too late for it, and its retry be refused.
  if (backup.status === "completed") void keepChecksum(backup);

  const server = await ServerModel.findById(backup.serverId);
  if (server) {
    await logAction(
      server.projectKey,
      payload.status === "completed" ? "BACKUP_COMPLETED" : "BACKUP_FAILED",
      backup.createdBy.toString(),
      {
        backupId: backup._id.toString(),
        serverId: backup.serverId.toString(),
        strategy: "async",
        jobId: payload.jobId,
      },
    );

    const details =
      payload.status === "completed"
        ? `Backup "${payload.filename ?? backup.filename}" completed successfully.`
        : `Backup failed: ${payload.error ?? "Unknown error"}`;
    sendServerEventToDiscordModule(
      server._id.toString(),
      payload.status === "completed" ? "BACKUP_COMPLETED" : "BACKUP_FAILED",
      server.name,
      details,
    ).catch((e) => console.warn("[backup-strategy] Discord notify failed:", e));
  }

  return backup.toObject() as IBackup;
}

/**
 * Keeps the checksum of a completed archive on this machine that has none (an
 * async-backups module's, one of before), worked out through its host. Only
 * on the record as it was read: one whose file changed meanwhile, or that got
 * a checksum, is left as it is. One that cannot be worked out stays without
 * one: that is said once and marked on its record, and the next start of the
 * panel tries again. Never throws.
 */
async function keepChecksum(backup: Pick<IBackup, "_id" | "path" | "checksumMissedAt">): Promise<boolean> {
  let sha256: string;
  try {
    let location: string;
    try {
      location = backupLocation(backup);
    } catch {
      throw new Error("its file is not in the backup folder");
    }
    sha256 = (await hostFor({ host: null }).transfer.checksumArchive(location)).sha256;
  } catch (err) {
    await missedChecksum(backup, err);
    return false;
  }
  try {
    const kept = await BackupModel.updateOne(
      { _id: backup._id, path: backup.path, status: "completed", sha256: { $exists: false } },
      { $set: { sha256 }, $unset: { checksumMissedAt: 1 } },
    );
    return kept.modifiedCount === 1;
  } catch (err) {
    console.warn(`[backup-strategy] The checksum of backup ${backup._id} could not be kept:`, err);
    return false;
  }
}

/** Says once that the checksum of a backup could not be worked out, and marks its record so. */
async function missedChecksum(backup: Pick<IBackup, "_id" | "checksumMissedAt">, err: unknown): Promise<void> {
  if (backup.checksumMissedAt) return;
  console.warn(
    `[backup-strategy] Could not work out the checksum of backup ${backup._id}; it is kept without one (tried again at each start, not said again):`,
    err instanceof Error ? err.message : String(err),
  );
  await BackupModel.updateOne({ _id: backup._id }, { $set: { checksumMissedAt: new Date() } }).catch(() => {});
}

/**
 * The startup pass over archives without a checksum: after each archive it
 * waits as long as that one took, and at least `pauseMs`, so it reads a disk
 * at most half the time, beside the servers that run on it.
 */
export const checksumPass = { pauseMs: 1_000 };

/**
 * Works out the checksum of each completed backup on this machine that has
 * none, one after the other, with a pause after each (checksumPass): those
 * v1.3.0 completed at its first start (the v1.2 worker made them), those of
 * before checksums, and an async-backups module's whose checksum the panel
 * stopped in. From then on each is checked as one made with a checksum is.
 * Called in the background when the panel starts; a backup on a node is that
 * node's runner's, and not asked for.
 */
export async function keepMissingChecksums(): Promise<void> {
  await connectDB();
  const backups = await BackupModel.find({
    status: "completed",
    sha256: { $exists: false },
    host: { $in: [null, LOCAL_HOST_ID] },
    path: { $type: "string" },
  })
    .select("_id path checksumMissedAt")
    .lean<Pick<IBackup, "_id" | "path" | "checksumMissedAt">[]>();
  let kept = 0;
  for (const [i, backup] of backups.entries()) {
    const started = Date.now();
    if (await keepChecksum(backup)) kept++;
    if (i < backups.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(checksumPass.pauseMs, Date.now() - started)));
    }
  }
  if (backups.length > 0) {
    console.log(`[backup-strategy] Worked out the checksum of ${kept} of ${backups.length} backup(s) that had none`);
  }
}

/* ------------------------------------------------------------------ */
/*  Share — upload an existing backup to Paperview                    */
/* ------------------------------------------------------------------ */

export async function shareBackup(
  backupId: string,
  force = false,
  /** Who shares it: a node's archive comes to the panel as that user's download. */
  userId?: string,
): Promise<IBackup> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");
  if (backup.status !== "completed") throw new Error("Backup is not completed");
  if (backup.shareUrl && !force) throw new Error("Backup already shared");

  // One share of a backup at a time: each reads its whole archive, and one
  // sent again while another runs would only read it once more.
  const key = String(backup._id);
  if (sharingNow().has(key)) throw new HttpError(409, SHARE_RUNNING, SHARE_RUNNING_CODE);
  sharingNow().add(key);
  try {
    return await shareNow(backup, userId);
  } finally {
    sharingNow().delete(key);
  }
}

declare global {
  var aetheraSharingBackups: Set<string> | undefined;
}

/** The ids of the backups being shared now. */
const sharingNow = () => (globalThis.aetheraSharingBackups ??= new Set<string>());

async function shareNow(backup: HydratedDocument<IBackup>, userId: string | undefined): Promise<IBackup> {
  const ready = await isPaperviewReady();
  if (!ready) throw new Error("Paperview is not available");

  // The archive is read once, from the first place the panel can reach, and
  // checked as it is read, as a download is: on this machine piece by piece,
  // from a node as one stream, which takes one of the user's transfer slots
  // there before the node reads a byte, for as long as it sends. The piece
  // that ends an archive that is not the one that was made is never sent,
  // and Paperview is not asked to make a share of what was. (The pieces it
  // has by then stay in its folder of unfinished uploads: it takes no
  // removal of one.)
  const place = readablePlace(backup);
  const host = hostFor(place);
  let size: number | null;
  let read: (offset: number, length: number) => Promise<Uint8Array>;
  let done = async () => {};
  if (isLocalHost(place)) {
    size = await host.backups.size(place.location);
    read = checkedPieces((offset, length) => host.backups.read(place.location, offset, length), size ?? 0, backup.sha256);
  } else {
    const opened = await host.backups.open(place.location, userId !== undefined ? { userId } : undefined);
    const reader = readInOrder(checkedArchive(opened.stream, backup.sha256));
    size = opened.size;
    read = reader.read;
    done = reader.cancel;
  }
  if (size === null) throw new Error("Backup file not found");

  let result;
  try {
    result = await uploadBackupToShare({
      size,
      read,
      filename: backup.filename,
      title: `Backup: ${backup.name} — ${new Date(backup.createdAt).toLocaleString("de-DE")}`,
      description: `Server backup (${backup.components.join(", ")})`,
    });
  } finally {
    await done();
  }

  backup.shareUrl = result.shareUrl;
  backup.shareId = result.shareId;
  await backup.save();

  return backup.toObject() as IBackup;
}

/* ------------------------------------------------------------------ */
/*  Worker-backed paths (built-in fallback — no external module)      */
/* ------------------------------------------------------------------ */

/**
 * Create a backup using an off-thread worker process.
 * Returns an IBackup with status "in_progress"; the backup is updated
 * to "completed" by the runner once the worker finishes.
 */
async function createBackupViaWorker(
  serverId: string,
  components: BackupComponent[],
  actorId: string,
  sharingAvailable: boolean,
  bypassStateGuard = false,
  reason?: string,
): Promise<IBackup> {
  await connectDB();

  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");

  // Only allow backup from stable states — reject transitional ones.
  if (!bypassStateGuard && server.status !== "stopped" && server.status !== "running") {
    throw badRequest(
      `Cannot start a backup while the server is ${server.status}. ` +
        "Wait for the server to finish before triggering a backup.",
    );
  }

  await assertBackupQuota(server);

  const serverWasRunning = server.status === "running";

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const safeName = server.name.replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `${ts}-${safeName}.tar.gz`;
  // On a node: where the archive is in the node's backup folder.
  const filePath = recordPath(server.host, `${serverId}/${filename}`);

  // Atomically claim the per-server backup slot (see unique partial index on BackupModel).
  let backup: IBackup;
  try {
    backup = await BackupModel.create({
      serverId: server._id,
      name: server.name,
      filename,
      path: filePath,
      size: 0,
      components,
      status: "in_progress",
      strategy: "sync",
      ...(isLocalHost(server) ? {} : { host: server.host }),
      saveOffIssued: false,
      createdBy: actorId,
    });
  } catch (err: unknown) {
    if ((err as { code?: number }).code === 11000) {
      throw conflict(
        "A backup is already in progress for this server. " +
          "Wait for it to complete or cancel it before starting a new one.",
      );
    }
    throw err;
  }

  let saveOffIssued = false;
  let dispatched = false;
  try {
    if (serverWasRunning) {
      await issueMinecraftSaveOff(serverId);
      saveOffIssued = true;
      await BackupModel.findByIdAndUpdate(backup._id, { saveOffIssued: true });
    }

    const job = await AsyncJobModel.create({
      type: "backup:create",
      status: "pending",
      progress: 0,
      message: "Queued",
      payload: {
        backupId: backup._id.toString(),
        serverId,
        actorId,
        components,
        sharingAvailable,
        serverWasRunning,
        ...(reason ? { reason } : {}),
      },
    });

    await BackupModel.findByIdAndUpdate(backup._id, { jobId: job._id.toString() });

    await logAction(server.projectKey, "BACKUP_STARTED", actorId, {
      backupId: backup._id.toString(),
      serverId,
      strategy: "worker",
    });

    // The host is told the server and the name of the archive; where that is
    // on its disk is the host's business.
    dispatchBackupJob(job._id.toString(), "backup:create", {
      server: serverRef(server),
      filename,
      components,
      ...(server.host ? { host: server.host } : {}),
    }).catch((err) => {
      console.error(`[backup-strategy] Failed to dispatch backup:create job ${job._id}:`, err);
    });

    dispatched = true;
    return (await BackupModel.findById(backup._id).lean()) as IBackup;
  } catch (err) {
    if (saveOffIssued && !dispatched) await saveOnAgain(serverId, backup._id);
    await BackupModel.findByIdAndUpdate(backup._id, {
      status: "failed",
      errorMessage: err instanceof Error ? err.message : "Unknown error",
    });
    throw err;
  }
}

/**
 * Restore selected components from a backup to a server, off the main thread.
 * Returns a job record that the client can poll via GET /api/jobs/[jobId].
 */
export async function restoreBackupViaWorker(
  backupId: string,
  serverId: string,
  components: BackupComponent[],
  actorId: string,
  attempt = 1,
): Promise<IAsyncJob> {
  await connectDB();

  const found = await ServerModel.findById(serverId);
  if (!found) throw new Error("Server not found");

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");
  assertRestorable(backup);

  // An archive is unpacked on the server's host; one kept elsewhere is copied
  // there first, in the job. Neither host may be away.
  assertHostReachable(found);
  const source = restoreSource(backup, found);
  try {
    return await restoreArchiveViaWorker(source, serverId, components, actorId, {
      ...(backup.sha256 ? { sha256: backup.sha256 } : {}),
      // As its record names it (lower-case hex), whatever case it was asked with: looked up by it.
      payload: { backupId: backup._id.toString() },
      // Asked once the server is held: the record may have moved since it was read (the target's backups moved back).
      stillTheSource: () => stillTheSource(backup._id, source, found),
    });
  } catch (err) {
    // Moved in that moment: once more, from the record as it is now.
    if (err instanceof RestoreSourceMoved && attempt < 3) {
      return restoreBackupViaWorker(backupId, serverId, components, actorId, attempt + 1);
    }
    throw err;
  }
}

/**
 * Restore selected components of the archive at `source` to a server, off the
 * main thread. An archive on another host than the server's is copied there
 * first, in the job. With `sha256`, the archive is checked against it before
 * anything is unpacked. `payload` is kept with the job. `afterCopy` is called
 * once, when the job no longer reads the archive at `source`: after its copy,
 * when the job has ended, or when no job was started. `ended` is called once
 * a job that was started has ended, after what came of it was written down,
 * with whether it is done; also, as not done, when it could not be run.
 * Returns a job record that the client can poll via GET /api/jobs/[jobId].
 */
export async function restoreArchiveViaWorker(
  source: BackupPlace,
  serverId: string,
  components: BackupComponent[],
  actorId: string,
  options: {
    sha256?: string;
    payload?: Record<string, unknown>;
    /** Asked once the server is held: false when the archive is not where it was read from (RestoreSourceMoved). */
    stillTheSource?: () => Promise<boolean>;
    afterCopy?: () => void;
    ended?: (done: boolean) => void | Promise<void>;
  } = {},
): Promise<IAsyncJob> {
  // The job says it after the copy and again when it ends: said once.
  let said = false;
  const afterCopy = () => {
    if (said) return;
    said = true;
    options.afterCopy?.();
  };
  try {
    return await startRestore(source, serverId, components, actorId, options, afterCopy);
  } catch (err) {
    // No job was started: nothing reads the archive.
    afterCopy();
    throw err;
  }
}

async function startRestore(
  source: BackupPlace,
  serverId: string,
  components: BackupComponent[],
  actorId: string,
  options: {
    sha256?: string;
    payload?: Record<string, unknown>;
    stillTheSource?: () => Promise<boolean>;
    ended?: (done: boolean) => void | Promise<void>;
  },
  afterCopy: () => void,
): Promise<IAsyncJob> {
  await connectDB();

  const found = await ServerModel.findById(serverId);
  if (!found) throw new Error("Server not found");

  // The archive is unpacked on the server's host, which may not be away.
  assertHostReachable(found);
  const copied = needsCopy(source, found);
  const where = copied ? { from: source } : { location: source.location };

  // A user copies one backup at a time; given back once it is copied.
  const held = copied ? holdRestoreCopy(actorId) : () => {};
  const copyDone = () => {
    held();
    afterCopy();
  };

  // Nothing starts the server until the job has ended; the runner gives the
  // claim back (see backup-runner).
  let server;
  let job;
  try {
    server = await claimRestore(serverId);
    try {
      // Held now: a record that moved since it was read is seen here (and one that moves from here on keeps its old copy).
      if (options.stillTheSource && !(await options.stillTheSource())) throw new RestoreSourceMoved();
      job = await AsyncJobModel.create({
        type: "backup:restore",
        status: "pending",
        progress: 0,
        message: "Queued",
        payload: { ...options.payload, serverId, components, actorId },
      });
    } catch (err) {
      await releaseRestore(serverId);
      throw err;
    }
  } catch (err) {
    copyDone();
    throw err;
  }

  const jobId = job._id.toString();
  // Said once: when the job has ended, or when it could not be run.
  let endedSaid = false;
  const ended = async () => {
    if (endedSaid || !options.ended) return;
    endedSaid = true;
    // A status that cannot be read is not done: what is kept for another try stays.
    const now = await AsyncJobModel.findById(jobId).select("status").lean().catch(() => null);
    await options.ended(now?.status === "done");
  };
  dispatchBackupJob(
    jobId,
    "backup:restore",
    {
      server: serverRef(server),
      ...where,
      components,
      ...(server.host ? { host: server.host } : {}),
    },
    { copyDone, ended, ...(options.sha256 ? { sha256: options.sha256 } : {}) },
  ).catch((err) => {
    console.error(`[backup-strategy] Failed to dispatch backup:restore job ${jobId}:`, err);
    copyDone();
    void releaseRestore(serverId).catch(() => {});
    void ended().catch((e) => console.warn(`[backup-strategy] What follows job ${jobId} failed:`, e));
  });

  return job.toObject() as IAsyncJob;
}

/**
 * Import an uploaded archive off the main thread. `staged` names the upload
 * in the import staging of the panel's machine, as the host's backups do.
 * Returns a job record; the backup document is created when the worker finishes.
 */
export async function importBackupViaWorker(
  staged: string,
  filename: string,
  actorId: string,
  options: {
    /**
     * Called once the job has ended, done or failed, after its backup was
     * written down; also when it could not be started.
     */
    ended?: () => void | Promise<void>;
  } = {},
): Promise<IAsyncJob> {
  await connectDB();

  const job = await AsyncJobModel.create({
    type: "backup:import",
    status: "pending",
    progress: 0,
    message: "Queued",
    payload: { actorId },
  });

  dispatchBackupJob(
    job._id.toString(),
    "backup:import",
    {
      staged,
      filename,
    },
    { ended: options.ended },
  ).catch(async (err) => {
    console.error(`[backup-strategy] Failed to dispatch backup:import job ${job._id}:`, err);
    // Not started, so it will not end: what waits for its end is let go now.
    await Promise.resolve()
      .then(options.ended)
      .catch((e) => console.warn(`[backup-strategy] What follows the end of job ${job._id} failed:`, e));
  });

  return job.toObject() as IAsyncJob;
}

