import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { restartHostRouter } from "@/lib/routing/routing.service";

export const dynamic = "force-dynamic";

/** POST /api/admin/routing/restart — recreates the router of the panel's machine. */
export const POST = withPermission("nodes.manage", async (_req, { session }) => {
  try {
    return Response.json({ state: await restartHostRouter(LOCAL_HOST_ID, session.userId) });
  } catch (error) {
    return errorResponse(error);
  }
});
