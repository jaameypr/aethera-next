import { withPermission } from "@/lib/auth/guards";
import { revokeNode } from "@/lib/nodes/node.service";

export const dynamic = "force-dynamic";

/** POST /api/nodes/<id>/revoke — takes the node's key away; its runner is cut off at once. */
export const POST = withPermission<{ id: string }>("nodes.manage", async (_req, { params, session }) => {
  await revokeNode(params.id, session.userId);
  return Response.json({ ok: true });
});
