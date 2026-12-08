import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest } from "@/lib/api/errors";
import { pieceError, pieceOffset, readPiece } from "@/lib/api/upload-pieces";
import { panelStore } from "@/lib/hosts";

/**
 * Receives one piece of an .mrpack file upload.
 * Headers: X-Upload-Id (UUID), X-Upload-Offset (where the piece starts; 0
 * starts the file anew, any other must be the size the upload has)
 * Body: raw binary (application/octet-stream), at most 8 MiB per piece
 * Answers { size }; a piece for another place is answered 409 with the size.
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const uploadId = req.headers.get("x-upload-id");
    const offset = pieceOffset(req);

    if (!uploadId || !/^[a-f0-9-]{36}$/i.test(uploadId)) {
      throw badRequest("Valid X-Upload-Id header required");
    }

    const piece = await readPiece(req);
    // The upload belongs to who sends its pieces (see the panel store).
    const size = await panelStore().packs.stageChunk(uploadId, offset, piece, session.userId);

    return Response.json({ size });
  } catch (error) {
    return pieceError(error);
  }
});
