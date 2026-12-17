import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { backupDeletedResponse } from "@/lib/api/backup-deleted";
import { errorResponse } from "@/lib/api/errors";
import { assertBackupAccess } from "@/lib/services/backup-access";
import { deleteBackup } from "@/lib/services/backup.service";

export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    const backup = await assertBackupAccess(params.backupId, session.userId);

    return Response.json({
      _id: backup._id.toString(),
      name: backup.name,
      filename: backup.filename,
      size: backup.size,
      components: backup.components,
      status: backup.status,
      strategy: backup.strategy,
      createdAt: new Date(backup.createdAt).toISOString(),
    });
  } catch (error) {
    return errorResponse(error);
  }
});

/**
 * Deletes a backup by itself: the way for one whose server was deleted, and
 * for an imported archive, which no server's route reaches.
 */
export const DELETE = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    await assertBackupAccess(params.backupId, session.userId);
    return backupDeletedResponse(await deleteBackup(params.backupId, session.userId));
  } catch (error) {
    return errorResponse(error);
  }
});
