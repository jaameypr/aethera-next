import { withPermission } from "@/lib/auth/guards";
import { startRunnerUpdate } from "@/lib/nodes/node-update.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/nodes/<id>/update — updates the node's runner to the panel's
 * runner image. Answers once the update is on record; the runner pulls the
 * image and replaces itself in the background, its servers keep running.
 */
export const POST = withPermission<{ id: string }>("nodes.manage", async (_req, { params, session }) => {
  return Response.json(await startRunnerUpdate(params.id, session.userId), { status: 202 });
});
