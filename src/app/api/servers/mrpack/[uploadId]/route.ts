import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { discardKeptPack } from "@/lib/services/pack-uploads.service";

/**
 * Removes a modpack file the user uploaded and no server took: the wizard
 * lets go of a pack it replaced, or one it no longer uses. Only the user's
 * own pack is removed; another user's id is answered 404.
 */
export const DELETE = withAuth<{ uploadId: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    await discardKeptPack(session.userId, params.uploadId);
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
});
