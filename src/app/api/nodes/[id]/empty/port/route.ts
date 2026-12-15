import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { moveSkippedWithPort } from "@/lib/services/host-empty.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/nodes/<id>/empty/port — `{ serverId, port }`: once the run has
 * ended, a server it skipped as its game port is taken on the target moves
 * there with `port` instead, as part of the run (202; the page follows it).
 */
export const POST = withPermission<{ id: string }>("nodes.manage", async (req, { params, session }) => {
  try {
    const body = (await req.json().catch(() => ({}))) as { serverId?: unknown; port?: unknown };
    return Response.json(
      { run: await moveSkippedWithPort(params.id, body?.serverId, body?.port, session.userId) },
      { status: 202 },
    );
  } catch (error) {
    return errorResponse(error);
  }
});
