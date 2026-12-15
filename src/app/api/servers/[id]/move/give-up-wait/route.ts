import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { giveUpWait } from "@/lib/services/server-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/servers/<id>/move/give-up-wait — stops waiting for the cleanups
 * of the server's move that wait for a host that cannot be reached (setting
 * a folder aside, removing a copy): what they would have done is left where
 * it is, and listed on the move (`move.waitGivenUp`). nodes.manage only
 * (checked by the service); nothing is removed.
 */
export const POST = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    if (!(await getServer(params.id))) throw notFound("Server not found");
    return Response.json({ move: await giveUpWait(params.id, session.userId) });
  } catch (error) {
    return errorResponse(error);
  }
});
