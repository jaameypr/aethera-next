import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { BackupModel, type IBackup, type BackupComponent } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { logAction } from "@/lib/services/project.service";
import { HostError } from "@/host/errors";
import {
  backupPlaces,
  localBackupDir,
  getLocalHost,
  hostFor,
  isLocalHost,
  localBackupPath,
  readablePlace,
  recordPath,
  serverRef,
  BACKUP_HOST_AWAY,
} from "@/lib/hosts";
import {
  claimRestore,
  leaveRestoreToNode,
  NODE_AWAY_RESTORING,
  releaseRestore,
} from "@/lib/services/server-restore";
import { settleLater } from "@/lib/services/backup-settle";
import { badRequest } from "@/lib/api/errors";
import { assertHostReachable } from "@/lib/nodes/server-guards";
import { isOnline } from "@/lib/nodes/presence";
import { isRemovedNode } from "@/lib/nodes/node.service";
import { archivePurpose } from "@/lib/nodes/remote-host";
import { assertTransferRoom } from "@/lib/nodes/transfer";
import {
  assertArchiveUnchanged,
  assertRestorable,
  checkedArchive,
  checksumOf,
  copyForRestore,
  holdRestoreCopy,
  needsCopy,
  RestoreSourceMoved,
  restoreSource,
  stillTheSource,
} from "@/lib/services/backup-copy";
import { sanitizeBackupFilename } from "@/lib/utils/backup-paths";
import { followedDownload } from "@/lib/services/backup-download-outcome";
import { assertBackupNotMoving } from "@/lib/services/server-move-gate";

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
 * Restores a backup into a server, on the server's host: from the archive
 * there, or from a copy of one kept on another host (made first, removed
 * after). Nothing starts the server until the restore has ended. Nothing is
 * unpacked from an archive that is not the one that was made, or of a backup
 * that was not completed (backup-copy).
 */
async function restoreInto(
  backup: IBackup,
  serverId: string,
  components?: BackupComponent[],
  userId?: string,
): Promise<IServer> {
  // The record may move to another place (the target's backups moved back) between
  // its read and the claim: the restore asks again, a few times, for the new place.
  for (let attempt = 1; ; attempt++) {
    const current = attempt === 1 ? backup : await BackupModel.findById(backup._id).lean<IBackup>();
    if (!current) throw new Error("Backup not found");
    assertRestorable(current);
    const found = await ServerModel.findById(serverId).select("host").lean();
    if (!found) throw new Error("Server not found");
    assertHostReachable(found);
    const source = restoreSource(current, found);

    // A user copies one backup at a time (backup-copy).
    const copyDone = needsCopy(source, found) && userId ? holdRestoreCopy(userId) : () => {};
    try {
      return await restoreClaimed(source, serverId, components, current.sha256, () =>
        stillTheSource(backup._id, source, found),
      );
    } catch (err) {
      if (!(err instanceof RestoreSourceMoved) || attempt >= 3) throw err;
    } finally {
      copyDone();
    }
  }
}

async function restoreClaimed(
  source: ReturnType<typeof restoreSource>,
  serverId: string,
  components?: BackupComponent[],
  sha256?: string,
  stillThere: () => Promise<boolean> = async () => true,
): Promise<IServer> {
  const server = await claimRestore(serverId);
  // Held now: a record that moved since it was read is seen here, and one that moves from here on keeps its old copy.
  let moved = false;
  try {
    moved = !(await stillThere());
  } catch (err) {
    await releaseRestore(serverId);
    throw err;
  }
  if (moved) {
    await releaseRestore(serverId);
    throw new RestoreSourceMoved();
  }
  // Whether the restore was sent to the server's host: from then on, it may write into its folder.
  let sent = false;
  try {
    const host = hostFor(server);
    if (needsCopy(source, server)) {
      // The copy checks the bytes as they pass.
      const copy = await copyForRestore(source, server.host, undefined, sha256, serverId);
      try {
        sent = true;
        await host.backups.restore(serverRef(server), copy.location, components);
      } finally {
        await copy.remove();
      }
    } else {
      await assertArchiveUnchanged(source, sha256);
      sent = true;
      await host.backups.restore(serverRef(server), source.location, components);
    }
  } catch (err) {
    if (sent && !isLocalHost(server) && err instanceof HostError && err.code === "HOST_UNREACHABLE") {
      // The restore may go on there; the server stays held back until the node says it has ended.
      leaveRestoreToNode(serverId);
      settleLater();
      throw new HostError("HOST_UNREACHABLE", NODE_AWAY_RESTORING);
    }
    await releaseRestore(serverId);
    throw err;
  }
  await releaseRestore(serverId);
  return server;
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
  assertHostReachable(server);
  if (server.status !== "stopped") {
    throw badRequest("Server must be stopped to create a backup");
  }

  await assertBackupQuota(server);

  const filename = backupFilename(server.name);
  const archive = await hostFor(server).backups.create(serverRef(server), { filename, components });
  // The host names the archive it made: it must be the one it was asked for.
  if (archive.location !== `${serverId}/${filename}`) {
    throw new Error("The host reported another archive than it was asked for");
  }
  const sha256 = await checksumOf({ ...(server.host ? { host: server.host } : {}), location: archive.location });

  const backup = await BackupModel.create({
    serverId: server._id,
    name: server.name,
    filename,
    path: recordPath(server.host, archive.location),
    size: archive.size,
    ...(sha256 ? { sha256 } : {}),
    components,
    status: "completed",
    strategy: "sync",
    ...(isLocalHost(server) ? {} : { host: server.host }),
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

/** Where the file of a deleted backup was left: outside the backup folder, or on a node that was removed. */
export type FileLeft = { fileLeftInPlace: false } | { fileLeftInPlace: true; where: "outside" | "removed-node" };

/**
 * Removes a backup's record and its file, in every place it is kept. A file
 * that lies outside the backup folder (the folder was moved), or on a node
 * that was removed from the panel, is left where it is, and said so. While a
 * node it is on is away, nothing is removed (HOST_UNREACHABLE): the record
 * stays, to be deleted when the node is back. `actorId`: who deletes it, for
 * the project's log.
 */
export async function deleteBackup(backupId: string, actorId: string): Promise<FileLeft> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");
  await assertBackupNotMoving(backup);

  const places = backupPlaces(backup);
  let left: FileLeft = places.length === 0 ? { fileLeftInPlace: true, where: "outside" } : { fileLeftInPlace: false };
  if (left.fileLeftInPlace) {
    console.warn(
      `[backups] Backup ${backupId}: its file ${backup.path} lies outside the backup folder; ` +
        "the record is removed, the file is left in place",
    );
  }

  // Which places can be cleared: every node must be there, or be gone for good.
  const toRemove = [];
  for (const place of places) {
    if (!place.host || isOnline(place.host)) {
      toRemove.push(place);
    } else if (await isRemovedNode(place.host)) {
      left = { fileLeftInPlace: true, where: "removed-node" };
      console.warn(
        `[backups] Backup ${backupId}: its file is on node ${place.host}, which was removed from the panel; ` +
          "the record is removed, the file is left there",
      );
    } else {
      throw new HostError("HOST_UNREACHABLE", BACKUP_HOST_AWAY);
    }
  }
  for (const place of toRemove) {
    try {
      await hostFor(place).backups.remove(place.location);
    } catch (err) {
      // A node that went away in between keeps the record; a file already gone does not.
      if ((err as { code?: unknown }).code === "HOST_UNREACHABLE") throw err;
    }
  }

  const server = await ServerModel.findById(backup.serverId);

  await BackupModel.findByIdAndDelete(backupId);

  if (server) {
    await logAction(server.projectKey, "BACKUP_DELETED", actorId, {
      backupId,
      filename: backup.filename,
    });
  }
  return left;
}

/**
 * Logs one warning that lists the backup records whose file lies outside
 * the backup folder: they cannot be restored, read or shared until the file
 * is moved back. Run when the panel starts.
 */
export async function reportBackupsOutsideFolder(): Promise<void> {
  await connectDB();
  const backups = await BackupModel.find({ status: "completed" })
    .select("_id path host copies")
    .lean<{ _id: { toString(): string }; path: string; host?: string; copies?: { host?: string; path: string }[] }[]>();
  const outside = backups.filter((backup) => backupPlaces(backup).length === 0);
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
  userId?: string,
): Promise<void> {
  await connectDB();

  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");

  const server = await restoreInto(backup, serverId, undefined, userId);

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

  const server = await restoreInto(backup, serverId, components);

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
  const sha256 = await checksumOf({ location: imported.location });

  const backup = await BackupModel.create({
    serverId: new mongoose.Types.ObjectId("000000000000000000000000"),
    name: filename.replace(/\.(tar\.gz|tgz|zip)$/i, ""),
    filename: imported.storedFilename,
    path: localBackupPath(imported.location),
    size: imported.size,
    ...(sha256 ? { sha256 } : {}),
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

  const place = readablePlace(backup);
  return hostFor(place).backups.analyse(place.location);
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

async function downloadable(backupId: string) {
  await connectDB();
  const backup = await BackupModel.findById(backupId);
  if (!backup) throw new Error("Backup not found");
  if (backup.status !== "completed") throw badRequest("The backup is not finished");
  return { backup, place: readablePlace(backup) };
}

/**
 * Whether the user may start a download of the backup now: refused while its
 * node is away, or when the user (or the server) has as many downloads open
 * on that node as it may. Reserves nothing: the page asks before it starts a
 * download, since the browser shows nothing of a refusal.
 */
export async function checkBackupDownload(backupId: string, userId: string): Promise<void> {
  const { place } = await downloadable(backupId);
  if (place.host) assertTransferRoom(place.host, archivePurpose(place.location, { userId }, "download"));
}

/**
 * A backup's archive to download, from the first place the panel can read
 * it. Its bytes are checked as they stream: an archive that is not the one
 * that was made ends with an error, never as a whole download (backup-copy).
 * With the page's `ticket`, how it ended is kept for the page to ask
 * (backup-download-outcome): the browser shows a download that broke off as
 * failed, the page would not.
 */
export async function openBackupDownload(
  backupId: string,
  userId: string,
  ticket?: string,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number; filename: string }> {
  const { backup, place } = await downloadable(backupId);
  const opened = await hostFor(place).backups.open(place.location, { userId });
  const checked = checkedArchive(opened.stream, backup.sha256);
  return {
    stream: ticket ? followedDownload(checked, userId, ticket) : checked,
    size: opened.size,
    filename: backup.filename,
  };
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
