import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest, errorResponse } from "@/lib/api/errors";
import { declaredSize, pieceError, pieceOffset, readPiece } from "@/lib/api/upload-pieces";
import {
  acceptImportPiece,
  cancelImportUpload,
  checkImportPiece,
} from "@/lib/services/backup-imports.service";

/** The X-Upload-Id header: a client-generated UUID, lowercase. */
function uploadIdOf(req: Request): string {
  const uploadId = req.headers.get("x-upload-id");
  if (!uploadId || !/^[a-f0-9-]{36}$/.test(uploadId)) {
    throw badRequest("Valid X-Upload-Id header required");
  }
  return uploadId;
}

/**
 * Receives one piece of a backup archive to import.
 * Headers:
 *   X-Upload-Id     client-generated UUID identifying the upload
 *   X-Upload-Offset where the piece starts; 0 starts the upload (again), any
 *                   other must be the size the upload has
 *   X-Upload-Size   the whole upload's size; the first piece fixes it
 * Body: raw binary (application/octet-stream), at most 8 MiB per piece
 * Answers { size }; a piece for another place is answered 409 with the size.
 * The first piece of an upload that would take the user past their import
 * limit is refused (413 IMPORT_LIMIT) before its body is read.
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const uploadId = uploadIdOf(req);
    const offset = pieceOffset(req);
    const size = declaredSize(req);
    await checkImportPiece(session.userId, uploadId, offset, size);

    const piece = await readPiece(req);
    // The upload belongs to who sends its pieces.
    const after = await acceptImportPiece(session.userId, uploadId, offset, size, piece);
    return Response.json({ size: after });
  } catch (error) {
    return pieceError(error);
  }
});

/** Removes the user's upload (X-Upload-Id) and frees what it took of their import limit. */
export const DELETE = withAuth(async (req: NextRequest, { session }) => {
  try {
    await cancelImportUpload(session.userId, uploadIdOf(req));
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
