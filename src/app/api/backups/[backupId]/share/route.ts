import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { shareBackup } from "@/lib/services/backup-strategy.service";
import { assertBackupAccess } from "@/lib/services/backup-access";

export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    // Sharing publishes the archive under a public link.
    await assertBackupAccess(params.backupId, session.userId);

    const force = req.nextUrl.searchParams.get("force") === "true";
    const backup = await shareBackup(params.backupId, force, session.userId);
    return Response.json({
      shareUrl: backup.shareUrl,
      shareId: backup.shareId,
    });
  } catch (error) {
    return errorResponse(error);
  }
});
