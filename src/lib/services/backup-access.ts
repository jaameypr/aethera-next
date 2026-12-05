import "server-only";

import mongoose, { type QueryFilter } from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { BackupModel, type IBackup } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ProjectModel } from "@/lib/db/models/project";
import { UserModel } from "@/lib/db/models/user";
import { RoleModel } from "@/lib/db/models/role";
import { hasPermission } from "@/lib/permissions";
import { assertServerPermission } from "@/lib/services/server-access";
import { forbidden, notFound } from "@/lib/api/errors";

/*
 * Who may use a backup (see it, read its contents, restore it, share it):
 *
 * - The backup belongs to a server that exists: whoever holds
 *   `server.backups` on that server. The project owner always does.
 *   Nothing else counts here, neither having created the backup nor a
 *   global permission.
 * - The backup has no server (an imported archive, or its server was
 *   deleted): the user who created it, and holders of the global
 *   permission below.
 */

const SERVER_PERMISSION = "server.backups";
/** "Manage uploaded files and backups", see src/lib/permission-presets.ts. */
const SERVERLESS_PERMISSION = "files.manage";

async function loadBackup(backupId: string): Promise<IBackup> {
  if (!mongoose.isValidObjectId(backupId)) throw notFound("Backup not found");
  await connectDB();
  const backup = await BackupModel.findById(backupId).lean<IBackup>();
  if (!backup) throw notFound("Backup not found");
  return backup;
}

async function holdsGlobalPermission(userId: string, permission: string): Promise<boolean> {
  const user = await UserModel.findById(userId).lean();
  if (!user) return false;
  const roles = await RoleModel.find({ name: { $in: user.roles } }).lean();
  return hasPermission(
    user.permissions,
    roles.flatMap((r) => r.permissions),
    permission,
  );
}

/** Throws unless the user may use the backup. Returns the backup. */
export async function assertBackupAccess(backupId: string, userId: string): Promise<IBackup> {
  const backup = await loadBackup(backupId);

  const server = await ServerModel.findById(backup.serverId).lean<IServer>();
  if (server) {
    await assertServerPermission(server, userId, SERVER_PERMISSION);
    return backup;
  }

  if (backup.createdBy?.toString() === userId) return backup;
  if (await holdsGlobalPermission(userId, SERVERLESS_PERMISSION)) return backup;
  throw forbidden("Permission denied");
}

/**
 * A filter that matches exactly the backups `assertBackupAccess` lets the
 * user use. Combine it with further conditions through `$and`.
 */
export async function accessibleBackupFilter(userId: string): Promise<QueryFilter<IBackup>> {
  if (!mongoose.isValidObjectId(userId)) return { _id: { $in: [] } };
  await connectDB();
  const uid = new mongoose.Types.ObjectId(userId);

  // Servers on which the user holds server.backups: all servers of the
  // projects they own, plus servers that grant it to them directly. The
  // second group counts only while the server's project exists, as in
  // assertServerPermission.
  const ownedProjectKeys: string[] = await ProjectModel.find({ owner: uid }).distinct("key");
  const granted = await ServerModel.find({
    access: { $elemMatch: { userId: uid, permissions: SERVER_PERMISSION } },
  })
    .select("_id projectKey")
    .lean();
  const liveProjectKeys = new Set<string>(
    await ProjectModel.find({ key: { $in: granted.map((s) => s.projectKey) } }).distinct("key"),
  );
  const ownedServerIds = await ServerModel.find({
    projectKey: { $in: ownedProjectKeys },
  }).distinct("_id");
  const serverIds = [
    ...ownedServerIds,
    ...granted.filter((s) => liveProjectKeys.has(s.projectKey)).map((s) => s._id),
  ];

  // Backups without a server: the user's own, or all of them with the
  // global permission. "Without a server" has to be looked up, because the
  // backup keeps the id of a server that was deleted.
  const seesAllServerless = await holdsGlobalPermission(userId, SERVERLESS_PERMISSION);
  const scope: QueryFilter<IBackup> = seesAllServerless ? {} : { createdBy: uid };
  const referenced = await BackupModel.distinct("serverId", scope);
  const existing = new Set(
    (await ServerModel.find({ _id: { $in: referenced } }).distinct("_id")).map(String),
  );
  const serverlessIds = referenced.filter((id) => !existing.has(String(id)));

  return {
    $or: [
      { serverId: { $in: serverIds } },
      { ...scope, serverId: { $in: serverlessIds } },
    ],
  };
}

/**
 * Assert that a backup is one of the given server's backups.
 *
 * The routes under /api/servers/[id]/backups/[backupId] check the caller's
 * permission on server [id]. Without this check that permission would reach
 * every backup in the system, also those of other servers.
 */
export async function assertBackupBelongsToServer(
  backupId: string,
  serverId: string,
): Promise<IBackup> {
  const backup = await loadBackup(backupId);
  if (backup.serverId?.toString() !== serverId) throw notFound("Backup not found");
  return backup;
}
