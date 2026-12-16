import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { declaredSize, pieceError, pieceOffset, readPiece } from "@/lib/api/upload-pieces";
import {
  acceptUserFilePiece,
  cancelUserFileUpload,
  checkUserFilePiece,
} from "@/lib/services/user-file-uploads.service";

/** The X-Upload-Id header: a client-generated UUID; the service checks it. */
const uploadIdOf = (req: Request): string => req.headers.get("x-upload-id") ?? "";

/**
 * Receives one piece of a file for the user's directory.
 * Headers:
 *   X-Upload-Id     client-generated UUID identifying the upload
 *   X-Upload-Offset where the piece starts; 0 starts the upload (again), any
 *                   other must be the size the upload has
 *   X-Upload-Size   the whole upload's size; the first piece fixes it
 * Body: raw binary (application/octet-stream), at most 8 MiB per piece
 * Answers { size }; a piece for another place is answered 409 with the size.
 * The first piece of a file that would take the user past the most their
 * files may take is refused (413 USER_FILES_LIMIT) before its body is read.
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const uploadId = uploadIdOf(req);
    const offset = pieceOffset(req);
    const size = declaredSize(req);
    await checkUserFilePiece(session.userId, uploadId, offset, size);

    const piece = await readPiece(req);
    // The upload belongs to who sends its pieces.
    return Response.json({ size: await acceptUserFilePiece(session.userId, uploadId, offset, size, piece) });
  } catch (error) {
    return pieceError(error);
  }
});

/** Removes the user's upload (X-Upload-Id) that is not finished, and frees what it took. */
export const DELETE = withAuth(async (req: NextRequest, { session }) => {
  try {
    await cancelUserFileUpload(session.userId, uploadIdOf(req));
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
