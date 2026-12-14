import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest } from "@/lib/api/errors";
import { pieceError } from "@/lib/api/upload-pieces";
import { describeMrpackIndex } from "@/lib/services/pack-resolution.service";
import { finishPackUpload } from "@/lib/services/pack-uploads.service";

/**
 * Finalizes an .mrpack chunked upload: reads the reassembled temp file,
 * parses modrinth.index.json, and returns pack metadata + uploadId.
 * The .mrpack file is kept in the panel's store until createServer hands it
 * to the new server.
 * Body: { uploadId: string, filename?: string }
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const body = await req.json() as { uploadId?: string; filename?: string };
    const { uploadId } = body;

    if (!uploadId || !/^[a-f0-9-]{36}$/.test(uploadId)) {
      throw badRequest("Valid uploadId required");
    }

    // Only the pack's index is read, from the file on disk: the pack itself
    // is never held in memory. The file is kept under its id so createServer
    // can find it later.
    // A file that is no .mrpack says so (a plain message); anything else is
    // answered by the one rule for errors (see errorResponse).
    const index = await finishPackUpload(session.userId, uploadId);
    if (index === null) throw badRequest("Upload-Datei nicht gefunden. Bitte erneut hochladen.");

    const info = describeMrpackIndex(index);

    return Response.json({ ok: true, uploadId, data: info });
  } catch (error) {
    console.error("[mrpack-process] Error:", error);
    // A user with too many uploads open is told to wait, as for a piece.
    const answer = pieceError(error);
    return Response.json({ ok: false, ...(await answer.json()) }, { status: answer.status });
  }
});
