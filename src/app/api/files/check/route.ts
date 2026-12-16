import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { pieceError } from "@/lib/api/upload-pieces";
import { checkUserFile } from "@/lib/services/user-file-uploads.service";

/**
 * Whether a file could be taken, asked before anything of it is sent:
 * `{ filename, identifier, size }`. 204, or the refusal its upload would end
 * in: IDENTIFIER_TAKEN, TOO_LARGE, USER_FILES_LIMIT, NO_DISK_ROOM.
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const body: unknown = await req.json().catch(() => null);
    await checkUserFile(session.userId, typeof body === "object" && body !== null ? body : {});
    return new Response(null, { status: 204 });
  } catch (error) {
    return pieceError(error);
  }
});
