import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, badRequest } from "@/lib/api/errors";
import { getLocalHost } from "@/lib/hosts";

/**
 * Receives a single chunk of a large file upload.
 * Chunks arrive sequentially; chunk 0 creates / overwrites the staged file,
 * subsequent chunks are appended.
 *
 * Headers:
 *   X-Upload-Id   — client-generated UUID identifying the upload session
 *   X-Chunk-Index  — 0-based chunk number
 * Body: raw binary (application/octet-stream), max ~5 MB per chunk
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const uploadId = req.headers.get("x-upload-id");
    const chunkIndex = parseInt(req.headers.get("x-chunk-index") || "0", 10);

    if (!uploadId || !/^[a-f0-9-]{36}$/i.test(uploadId)) {
      throw badRequest("Valid X-Upload-Id header required");
    }

    const chunk = new Uint8Array(await req.arrayBuffer());
    // The upload belongs to who sends its pieces (see the host's stageChunk).
    await getLocalHost().backups.stageChunk(uploadId, chunkIndex, chunk, session.userId);

    return Response.json({ ok: true, chunk: chunkIndex, received: chunk.length });
  } catch (error) {
    console.error("[backup-chunk] Error:", error);
    return errorResponse(error);
  }
});
