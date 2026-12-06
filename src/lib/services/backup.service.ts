import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { BackupModel, type IBackup, type BackupComponent } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { logAction } from "@/lib/services/project.service";
import {
  backupLocation,
  localBackupDir,
  getLocalHost,
  hostFor,
  localBackupPath,
  serverRef,
  type Host,
} from "@/lib/hosts";
import { claimRestore, releaseRestore } from "@/lib/services/server-restore";
import { badRequest } from "@/lib/api/errors";
import { assertBackupsHere } from "@/lib/nodes/server-guards";
import { sanitizeBackupFilename } from "@/lib/utils/backup-paths";

// The archives are on a host: in its backup directory, made from and unpacked
// into the folder of a server on that host. This service keeps the records
// and the rules, and names to the host the server and the archive it means.

export interface BackupComponents {
  components: Record<BackupComponent, string[]>;
  totalFiles: number;
  totalSize: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Throws if the server's backup quota would be exceeded by a new backup.
 * Uses the uncompressed server data dir size as a conservative upper bound
 * for the new backup size (actual compressed .tar.gz will typically be smaller).
 */
export async function assertBackupQuota(server: IServer): Promise<void> {
  if (server.maxBackupStorageGb == null) return;

  const limitBytes = server.maxBackupStorageGb * 1024 ** 3;

  const result = await BackupModel.aggregate<{ total: number }>([
    {
      $match: {
        serverId: server._id,
        status: "completed",
      },
    },
    { $group: { _id: null, total: { $sum: "$size" } } },
  ]);
  const usedBytes: number = result[0]?.total ?? 0;

  // Unknown is not small: a folder that cannot be measured refuses the backup.
  let estimatedNewBytes: number;
  try {
    estimatedNewBytes = await hostFor(server).serverDir.size(serverRef(server));
  } catch (err) {
    console.warn(`[backups] Could not measure the folder of server ${server._id}:`, err);
    throw badRequest(
      "The server's folder could not be measured, so its backup quota cannot be checked. " +
        "No backup was made.",
    );
  }

  if (usedBytes + estimatedNewBytes > limitBytes) {
    const usedGb = (usedBytes / 1024 ** 3).toFixed(2);
    throw new Error(
      `Backup quota exceeded: ${usedGb} GB used of ${server.maxBackupStorageGb} GB allowed. ` +
        "Delete old backups to free space before creating a new one.",
    );
  }
}

function backupFilename(name: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${ts}-${safeName}.tar.gz`;
}

/**
 * The host that holds both the archive and the server's folder. An archive is
 * unpacked on the host it is on; moving one to another host is not something
 * a restore does.
 */
function hostOfBoth(backup: Pick<IBackup, "host">, server: Pick<IServer, "host">): Host {
  const host = hostFor(server);
  if (hostFor(backup) !== host) {
    throw badRequest("The backup is on another host than the server");
  }
  return host;
}

// ---------------------------------------------------------------------------
// Service functions
// ---------------------------------------------------------------------------

export async function createBackup(
  serverId: string,
  components: BackupComponent[],
  actorId: string,
): Promise<IBackup> {
  await connectDB();

  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  assertBackupsHere(server);
  if (server.status !== "stopped") {
    throw badRequest("Server must be stopped to create a backup");
  }

  await assertBackupQuota(server);

  const filename = backupFilename(server.name);
  const archive = await hostFor(server).backups.create(serverRef(server), { filename, components });

  const backup = await BackupModel.create({
    serverId: server._id,
    name: server.name,
    filename,
    path: localBackupPath(archive.location),
    size: archive.size,
    components,
    status: "completed",
    strategy: "sync",
    ...(server.host ? { host: server.host } : {}),
    createdBy: actorId,
  });

  await logAction(server.projectKey, "BACKUP_CREATED", actorId, {
    backupId: backup._id.toString(),
    serverId,
    components,
  });

  return backup.toObject() as IBackup;
}

export async function listBackups(serverId: string): Promise<IBackup[]> {
  await connectDB();
  return BackupModel.find({ serverId })
    .sort({ createdAt: -1 })
    .lean<IBackup[]>();
}

/** The archive of a backup as its host names it, or null when it lies outside the backup folder. */
function locationOrNull(backup: { path: string }): string | null {
  try {
    return backupLocation(backup);
  } catch {
    return null;
  }
}

/**
 * Removes a backup's record and its file. A file that lies outside the
 * backup folder (the folder was moved) is left where it is, and said so.
 */
export async function deleteBackup(backupId: string): Promise<{ fileLeftInPlace: boolean }> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");

  const location = locationOrNull(backup);
  if (location === null) {
    console.warn(
      `[backups] Backup ${backupId}: its file ${backup.path} lies outside the backup folder; ` +
        "the record is removed, the file is left in place",
    );
  } else {
    try {
      await hostFor(backup).backups.remove(location);
    } catch {
      // file may already be gone
    }
  }

  const server = await ServerModel.findById(backup.serverId);

  await BackupModel.findByIdAndDelete(backupId);

  if (server) {
    await logAction(server.projectKey, "BACKUP_DELETED", backup.createdBy.toString(), {
      backupId,
      filename: backup.filename,
    });
  }
  return { fileLeftInPlace: location === null };
}

/**
 * Logs one warning that lists the backup records whose file lies outside
 * the backup folder: they cannot be restored, read or shared until the file
 * is moved back. Run when the panel starts.
 */
export async function reportBackupsOutsideFolder(): Promise<void> {
  await connectDB();
  const backups = await BackupModel.find({ status: "completed" })
    .select("_id path")
    .lean<{ _id: { toString(): string }; path: string }[]>();
  const outside = backups.filter((backup) => locationOrNull(backup) === null);
  if (outside.length === 0) return;
  console.warn(
    `[backups] ${outside.length} backup(s) have their file outside the backup folder ` +
      `(${localBackupDir()}) and cannot be restored, read or shared: ` +
      outside.map((backup) => `${backup._id.toString()} (${backup.path})`).join(", "),
  );
}

export async function restoreBackup(
  backupId: string,
  serverId: string,
): Promise<void> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");

  // Nothing starts the server until the restore has ended.
  const server = await claimRestore(serverId);
  try {
    await hostOfBoth(backup, server).backups.restore(serverRef(server), backupLocation(backup));
  } finally {
    await releaseRestore(serverId);
  }

  await logAction(server.projectKey, "BACKUP_RESTORED", backup.createdBy.toString(), {
    backupId,
    serverId,
    filename: backup.filename,
  });
}

export async function restoreBackupSelective(
  backupId: string,
  serverId: string,
  components: BackupComponent[],
): Promise<void> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");

  // Nothing starts the server until the restore has ended.
  const server = await claimRestore(serverId);
  try {
    await hostOfBoth(backup, server).backups.restore(
      serverRef(server),
      backupLocation(backup),
      components,
    );
  } finally {
    await releaseRestore(serverId);
  }

  await logAction(server.projectKey, "BACKUP_RESTORED", backup.createdBy.toString(), {
    backupId,
    serverId,
    filename: backup.filename,
    components,
  });
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/**
 * Import an uploaded archive that waits in the import staging of the panel's
 * machine (`staged`, as the host's backups name it).
 * Handles both .tar.gz and .zip (auto-converts ZIP → tar.gz).
 * Returns the created backup record.
 */
export async function importBackup(
  staged: string,
  requestedFilename: string,
  actorId: string,
): Promise<IBackup> {
  await connectDB();

  // The name becomes part of the stored path on the host.
  const filename = sanitizeBackupFilename(requestedFilename);

  const imported = await getLocalHost().backups.importArchive(staged, filename);

  const backup = await BackupModel.create({
    serverId: new mongoose.Types.ObjectId("000000000000000000000000"),
    name: filename.replace(/\.(tar\.gz|tgz|zip)$/i, ""),
    filename: imported.storedFilename,
    path: localBackupPath(imported.location),
    size: imported.size,
    components: imported.components,
    status: "completed",
    strategy: "import",
    createdBy: actorId,
  });

  return backup.toObject() as IBackup;
}

export async function describeBackupComponents(
  backupId: string,
): Promise<BackupComponents> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");

  return hostFor(backup).backups.analyse(backupLocation(backup));
}

export async function publishBackup(
  backupId: string,
): Promise<{ downloadUrl: string }> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");

  const token = Buffer.from(`${backupId}:${Date.now()}`).toString("base64url");
  return { downloadUrl: `/api/backups/download?token=${token}` };
}
