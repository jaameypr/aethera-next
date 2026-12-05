import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest, errorResponse } from "@/lib/api/errors";
import { panelStore } from "@/lib/hosts";

/**
 * Receives one chunk of an .mrpack file upload.
 * Headers: X-Upload-Id (UUID), X-Chunk-Index (0-based)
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
    // The upload belongs to who sends its pieces (see the panel store).
    await panelStore().packs.stageChunk(uploadId, chunkIndex, chunk, session.userId);

    return Response.json({ ok: true, chunk: chunkIndex, received: chunk.length });
  } catch (error) {
    console.error("[mrpack-chunk] Error:", error);
    return errorResponse(error);
  }
});
