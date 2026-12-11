import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { routerView } from "@/lib/routing/routing.service";

export const dynamic = "force-dynamic";

/** GET /api/nodes/<id>/router — the node's players' domain and the state of its router. */
export const GET = withPermission<{ id: string }>("nodes.manage", async (_req, { params }) => {
  try {
    return Response.json(await routerView(params.id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});
