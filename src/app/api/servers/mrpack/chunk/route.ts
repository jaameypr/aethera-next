import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest } from "@/lib/api/errors";
import { declaredSize, pieceError, pieceOffset, readPiece } from "@/lib/api/upload-pieces";
import { acceptPackPiece } from "@/lib/services/pack-uploads.service";

/**
 * Receives one piece of an .mrpack file upload.
 * Headers:
 *   X-Upload-Id     client-generated UUID identifying the upload
 *   X-Upload-Offset where the piece starts; 0 starts the upload (again), any
 *                   other must be the size the upload has
 *   X-Upload-Size   the whole upload's size; the first piece fixes it
 * Body: raw binary (application/octet-stream), at most 8 MiB per piece
 * Answers { size }; a piece for another place is answered 409 with the size.
 * A user with as many uploads open as they may have is answered 429.
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const uploadId = req.headers.get("x-upload-id");
    if (!uploadId || !/^[a-f0-9-]{36}$/.test(uploadId)) {
      throw badRequest("Valid X-Upload-Id header required");
    }
    const offset = pieceOffset(req);
    const size = declaredSize(req);

    const piece = await readPiece(req);
    // The upload belongs to who sends its pieces (see the panel store).
    return Response.json({ size: await acceptPackPiece(session.userId, uploadId, offset, size, piece) });
  } catch (error) {
    return pieceError(error);
  }
});
