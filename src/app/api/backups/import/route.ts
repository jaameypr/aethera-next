import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, badRequest } from "@/lib/api/errors";
import { pieceError } from "@/lib/api/upload-pieces";
import {
  finishImportUpload,
  importFromUrl,
  importUsage,
} from "@/lib/services/backup-imports.service";

export const dynamic = "force-dynamic";

/** GET /api/backups/import — what the user has imported and has under way, and the most they may: `{ stored, inProgress, limit }`. */
export const GET = withAuth(async (_req: NextRequest, { session }) => {
  try {
    return Response.json(await importUsage(session.userId), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

/**
 * POST /api/backups/import — imports an archive as a backup of the user's,
 * as a job (202 with its id): `{ url }` of a Paperview share, or `{ uploadId,
 * filename }` of an upload in pieces that has arrived whole. An import that
 * would take the user past their import limit is refused (413 IMPORT_LIMIT).
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const body: unknown = await req.json();
    if (typeof body !== "object" || body === null) throw badRequest("Provide 'url' or 'uploadId'");
    const { url, uploadId, filename } = body as { url?: unknown; uploadId?: unknown; filename?: unknown };

    let job: { jobId: string; status: string };
    if (url !== undefined) {
      job = await importFromUrl(session.userId, url);
    } else if (uploadId !== undefined) {
      job = await finishImportUpload(session.userId, uploadId, filename);
    } else {
      throw badRequest("Provide 'url' or 'uploadId'");
    }
    console.log(`[backup-import] Job queued: ${job.jobId}`);

    return Response.json(job, { status: 202 });
  } catch (error) {
    console.error("[backup-import] Error:", error);
    // A user with too many uploads open is told to wait, as for a piece.
    return pieceError(error);
  }
});
