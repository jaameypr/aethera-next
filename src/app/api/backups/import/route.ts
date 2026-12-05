import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, badRequest } from "@/lib/api/errors";
import { importBackupViaWorker } from "@/lib/services/backup-strategy.service";
import { downloadFromPaperview } from "@/lib/services/paperview.service";
import { getLocalHost } from "@/lib/hosts";
import { sanitizeBackupFilename } from "@/lib/utils/backup-paths";

export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const body = await req.json();

    // An archive that comes in waits in the import staging of the panel's
    // machine until the worker has taken it in.
    const backups = getLocalHost().backups;

    let staged: string;
    let filename: string;

    if (body.url) {
      // Paperview URL download
      console.log(`[backup-import] Downloading from Paperview: ${body.url}`);
      const download = await downloadFromPaperview(body.url);
      staged = (await backups.stageStream(download.body)).staged;
      filename = sanitizeBackupFilename(download.filename);
    } else if (body.uploadId) {
      // Finalize a chunked upload
      const uploadId = body.uploadId;
      if (typeof uploadId !== "string" || !/^[a-f0-9-]{36}$/i.test(uploadId)) {
        throw badRequest("Invalid uploadId");
      }

      // The name ends up in a path on disk; keep only a plain file name.
      filename = sanitizeBackupFilename(body.filename);

      // Only the user who sent the pieces finds the upload.
      const upload = await backups.stagedUpload(uploadId, session.userId);
      if (!upload) throw badRequest("Upload not found — chunks may have expired");
      console.log(`[backup-import] Queuing chunked upload: ${filename} (${upload.size} bytes)`);
      staged = upload.staged;
    } else {
      throw badRequest("Provide 'url' or 'uploadId'");
    }

    const job = await importBackupViaWorker(staged, filename, session.userId);
    console.log(`[backup-import] Job queued: ${job._id}`);

    return Response.json(
      { jobId: job._id.toString(), status: job.status },
      { status: 202 },
    );
  } catch (error) {
    console.error("[backup-import] Error:", error);
    return errorResponse(error);
  }
});
