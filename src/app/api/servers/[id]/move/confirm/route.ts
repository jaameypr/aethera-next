import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { confirmMove } from "@/lib/services/server-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/servers/<id>/move/confirm — confirms the server's move: what it
 * left behind is deleted. The owner or an admin of the server's project, as
 * they are now; for a move of "empty this host" also nodes.manage.
 */
export const POST = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    if (!(await getServer(params.id))) throw notFound("Server not found");
    return Response.json({ move: await confirmMove(params.id, session.userId) });
  } catch (error) {
    return errorResponse(error);
  }
});
