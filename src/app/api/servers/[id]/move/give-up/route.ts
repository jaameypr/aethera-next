import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { giveUpMove } from "@/lib/services/server-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/servers/<id>/move/give-up — gives up a confirmation or a going
 * back of the server's move that keeps failing: it is no longer tried, and
 * what it left is listed for an admin to remove by hand. nodes.manage only
 * (checked by the service); nothing is removed. Answered at once: a give-up
 * that waits for a try running now ends the move after it (`move.givingUp`).
 */
export const POST = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    if (!(await getServer(params.id))) throw notFound("Server not found");
    return Response.json({ move: await giveUpMove(params.id, session.userId) }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
