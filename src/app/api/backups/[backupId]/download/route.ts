import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { assertBackupAccess } from "@/lib/services/backup-access";
import { checkBackupDownload, openBackupDownload } from "@/lib/services/backup.service";

/** A file name as a header may carry it plainly: what is not a plain character becomes "_". */
function plainName(filename: string): string {
  return filename.replace(/[^A-Za-z0-9._ -]/g, "_");
}

/**
 * GET /api/backups/[backupId]/download — the backup's archive. From a node
 * it comes through the panel. `?check=1` only says whether a download may
 * start now (the page asks first: the browser shows nothing of a refusal).
 */
export const GET = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    await assertBackupAccess(params.backupId, session.userId);

    if (req.nextUrl.searchParams.get("check") !== null) {
      await checkBackupDownload(params.backupId, session.userId);
      return Response.json({ ok: true });
    }

    const { stream, size, filename } = await openBackupDownload(params.backupId, session.userId);
    return new Response(stream, {
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${plainName(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        "Content-Length": String(size),
        // An archive is never taken for a page or a script.
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
});
