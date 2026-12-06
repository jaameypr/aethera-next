import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { confirmHostEmptying } from "@/lib/services/host-empty.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/nodes/<id>/empty/confirm — the one confirmation: what the run
 * left is deleted. What cannot be deleted now (a host away, a cleanup that
 * waits) is listed on its item, and the run can be confirmed again.
 */
export const POST = withPermission<{ id: string }>("nodes.manage", async (_req, { params, session }) => {
  try {
    return Response.json({ run: await confirmHostEmptying(params.id, session.userId) });
  } catch (error) {
    return errorResponse(error);
  }
});
