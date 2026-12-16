import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { pieceError } from "@/lib/api/upload-pieces";
import { finishUserFile } from "@/lib/services/user-file-uploads.service";

/**
 * Puts an upload that has arrived whole into the user's directory:
 * `{ uploadId, filename, identifier, type }`. Asked again for the same
 * upload, it answers the same file.
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const body: unknown = await req.json().catch(() => null);
    const file = await finishUserFile(session.userId, typeof body === "object" && body !== null ? body : {});
    return Response.json(
      {
        _id: String(file._id),
        identifier: file.identifier,
        originalFilename: file.originalFilename,
        sizeBytes: file.sizeBytes,
        expiresAt: file.expiresAt,
      },
      { status: 201 },
    );
  } catch (error) {
    return pieceError(error);
  }
});
