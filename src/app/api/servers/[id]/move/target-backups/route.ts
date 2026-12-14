import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest, errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { keepTargetBackups, moveTargetBackups } from "@/lib/services/server-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/servers/<id>/move/target-backups — `{ action: "back" | "keep" }`,
 * after a move went back: the backups made on its target while the server was
 * there are moved back to the source (in the background; 202), or kept where
 * they are. Who may: as for a confirmation.
 */
export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    if (!(await getServer(params.id))) throw notFound("Server not found");
    const body = (await req.json().catch(() => undefined)) as { action?: unknown } | undefined;
    if (body?.action === "back") {
      return Response.json({ move: await moveTargetBackups(params.id, session.userId) }, { status: 202 });
    }
    if (body?.action === "keep") return Response.json({ move: await keepTargetBackups(params.id, session.userId) });
    throw badRequest('action must be "back" or "keep"');
  } catch (error) {
    return errorResponse(error);
  }
});
