import type { NextRequest } from "next/server";
import { errorResponse, badRequest } from "@/lib/api/errors";
import { requestedId } from "@/lib/api/object-id";
import { completeAsyncBackup } from "@/lib/services/backup-strategy.service";

/**
 * POST /api/backups/callback?token=…
 * Called by the async-backups module when a backup job completes.
 *
 * The module has no session, so this path is exempt from the session check in
 * the middleware and reachable by anyone who can reach the panel. Each job
 * gets a one-time token in its callback URL; completeAsyncBackup refuses a
 * report that does not carry it.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    if (!body.backupId || !body.jobId || !body.status) {
      throw badRequest("Missing required fields: backupId, jobId, status");
    }

    const authHeader = req.headers.get("authorization") ?? "";
    const token =
      req.nextUrl.searchParams.get("token") ??
      (authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null);

    const backup = await completeAsyncBackup(
      {
        backupId: requestedId(String(body.backupId)),
        jobId: String(body.jobId),
        status: body.status,
        filename: typeof body.filename === "string" ? body.filename : undefined,
        size: typeof body.size === "number" ? body.size : undefined,
        path: typeof body.path === "string" ? body.path : undefined,
        error: typeof body.error === "string" ? body.error : undefined,
        shareUrl: typeof body.shareUrl === "string" ? body.shareUrl : undefined,
        shareId: typeof body.shareId === "string" ? body.shareId : undefined,
      },
      token,
    );

    return Response.json({ success: true, backupId: backup._id.toString() });
  } catch (error) {
    return errorResponse(error);
  }
}
