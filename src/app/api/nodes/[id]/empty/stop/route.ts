import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { stopHostEmptying } from "@/lib/services/host-empty.service";

export const dynamic = "force-dynamic";

/** POST /api/nodes/<id>/empty/stop — the run ends after the server it moves now. */
export const POST = withPermission<{ id: string }>("nodes.manage", async (_req, { params }) => {
  try {
    return Response.json({ run: await stopHostEmptying(params.id) });
  } catch (error) {
    return errorResponse(error);
  }
});
