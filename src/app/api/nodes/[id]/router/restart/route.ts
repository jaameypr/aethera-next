import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { restartHostRouter } from "@/lib/routing/routing.service";

export const dynamic = "force-dynamic";

/** POST /api/nodes/<id>/router/restart — recreates the node's router; its players are disconnected for a moment. */
export const POST = withPermission<{ id: string }>("nodes.manage", async (_req, { params, session }) => {
  try {
    return Response.json({ state: await restartHostRouter(params.id, session.userId) });
  } catch (error) {
    return errorResponse(error);
  }
});
