import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { assertProjectAdmin } from "@/lib/services/project-access";
import { hostsOpenTo } from "@/lib/nodes/node.service";

export const dynamic = "force-dynamic";

/**
 * GET /api/projects/<key>/hosts — the hosts a server of the project may be
 * placed on, with what they have. Only for the project's owner and admins:
 * they are the ones who place servers.
 */
export const GET = withAuth<{ key: string }>(async (_req, { session, params }) => {
  try {
    await assertProjectAdmin(params.key, session.userId);
    return Response.json(await hostsOpenTo(params.key), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});
