import { withPermission } from "@/lib/auth/guards";
import { badRequest, errorResponse } from "@/lib/api/errors";
import { emptyRunView, startHostEmptying } from "@/lib/services/host-empty.service";

export const dynamic = "force-dynamic";

/** GET /api/nodes/<id>/empty — the latest run of "empty this host" (`local` for the panel's machine). */
export const GET = withPermission<{ id: string }>("nodes.manage", async (_req, { params }) => {
  try {
    return Response.json({ run: await emptyRunView(params.id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

/**
 * POST /api/nodes/<id>/empty — `{ to }`: moves every server of the host, and
 * the backups of deleted servers on it, to `to`, one after another. Covers
 * every project (`nodes.manage`). Answers once the run has started.
 */
export const POST = withPermission<{ id: string }>("nodes.manage", async (req, { params, session }) => {
  try {
    const body = await req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("The request body must be an object");
    const { to, ...rest } = body as Record<string, unknown>;
    if (Object.keys(rest).length) throw badRequest(`Unknown fields: ${Object.keys(rest).join(", ")}`);
    return Response.json({ run: await startHostEmptying(params.id, to, session.userId) }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
