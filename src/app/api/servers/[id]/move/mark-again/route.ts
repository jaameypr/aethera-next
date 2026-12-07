import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { markMoveAgain } from "@/lib/services/server-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/servers/<id>/move/mark-again — "set aside anyway": a going back
 * of the server's move stopped because its folder on the target lost the
 * move's mark (MOVE_MARK_MISSING). The folder is marked for the move again
 * and going back goes on, which sets it aside there for the confirmation.
 * nodes.manage only (checked by the service); refused for any other state.
 */
export const POST = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    if (!(await getServer(params.id))) throw notFound("Server not found");
    return Response.json({ move: await markMoveAgain(params.id, session.userId) }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
