import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { revertMove } from "@/lib/services/server-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/servers/<id>/move/revert — `{ understood: true, port? }`: back to
 * the state before the move, until it is confirmed. Everything since the move
 * is lost (it waits on the target for a confirmation). `port`: another game
 * port on the source, when its own is taken there now. Who may: as for a
 * confirmation.
 */
export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    if (!(await getServer(params.id))) throw notFound("Server not found");
    const body = await req.json().catch(() => undefined);
    return Response.json({ move: await revertMove(params.id, session.userId, body) }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
