import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { nodeState, updateNode } from "@/lib/nodes/node.service";

export const dynamic = "force-dynamic";

/** GET /api/nodes/<id> — whether a node has enrolled and is online (the add dialog waits for it). */
export const GET = withPermission<{ id: string }>("nodes.manage", async (_req, { params }) => {
  const state = await nodeState(params.id);
  if (!state) return Response.json({ error: "Node not found" }, { status: 404 });
  return Response.json(state, { headers: { "Cache-Control": "no-store" } });
});

/**
 * PATCH /api/nodes/<id> — what players connect to (`address`, "" to clear),
 * which projects may place servers on it (`allowedProjects`, null for all) and
 * its players' domain (`playersDomain`, "" to clear). With `playersDomain`, 200
 * `{ changedAddresses }`: how many servers got a new address; otherwise 204.
 */
export const PATCH = withPermission<{ id: string }>("nodes.manage", async (req, { params, session }) => {
  try {
    const body = await req.json().catch(() => undefined);
    const { changedAddresses } = await updateNode(params.id, body, session.userId);
    if (changedAddresses !== undefined) return Response.json({ changedAddresses });
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
