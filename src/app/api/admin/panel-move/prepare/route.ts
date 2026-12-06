import { withPermission } from "@/lib/auth/guards";
import { badRequest } from "@/lib/api/errors";
import { prepareMove } from "@/lib/services/panel-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/panel-move/prepare — prepares a move of the panel and puts
 * it into maintenance. Body: PrepareRequest.
 */
export const POST = withPermission(
  "admin.system",
  async (req, { session }) => {
    const body = await req.json().catch(() => {
      throw badRequest("Invalid JSON body");
    });
    return Response.json(await prepareMove(session.userId, body));
  },
  { duringMaintenance: true },
);
