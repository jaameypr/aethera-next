import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { firewallView } from "@/lib/nodes/firewall.service";

export const dynamic = "force-dynamic";

/** GET /api/nodes/<id>/firewall — what the node's firewall applied last; null where the node cannot say. */
export const GET = withPermission<{ id: string }>("nodes.manage", async (_req, { params }) => {
  try {
    return Response.json(await firewallView(params.id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});
