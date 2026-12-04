import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { assertBackupAccess } from "@/lib/services/backup-access";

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
