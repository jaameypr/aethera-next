import { withPermission } from "@/lib/auth/guards";
import { nodeState } from "@/lib/nodes/node.service";

export const dynamic = "force-dynamic";

/** GET /api/nodes/<id> — whether a node has enrolled and is online (the add dialog waits for it). */
export const GET = withPermission<{ id: string }>("nodes.manage", async (_req, { params }) => {
  const state = await nodeState(params.id);
  if (!state) return Response.json({ error: "Node not found" }, { status: 404 });
  return Response.json(state, { headers: { "Cache-Control": "no-store" } });
});
