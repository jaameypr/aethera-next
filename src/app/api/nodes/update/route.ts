import { withPermission } from "@/lib/auth/guards";
import { startAllRunnerUpdates } from "@/lib/nodes/node-update.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/nodes/update — updates every runner that has an update waiting
 * and can take the order; says which it left, and why.
 */
export const POST = withPermission("nodes.manage", async (_req, { session }) => {
  return Response.json(await startAllRunnerUpdates(session.userId), { status: 202 });
});
