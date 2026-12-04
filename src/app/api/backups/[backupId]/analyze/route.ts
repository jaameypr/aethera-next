import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { describeBackupComponents } from "@/lib/services/backup.service";
import { assertBackupAccess } from "@/lib/services/backup-access";

export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    await assertBackupAccess(params.backupId, session.userId);

    const result = await describeBackupComponents(params.backupId);
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
});
