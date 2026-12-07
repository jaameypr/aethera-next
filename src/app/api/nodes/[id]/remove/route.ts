import { withPermission } from "@/lib/auth/guards";
import { leftOnNode, removeNode } from "@/lib/nodes/node.service";

export const dynamic = "force-dynamic";

/** GET /api/nodes/<id>/remove — what is left on the node: its servers and backups. */
export const GET = withPermission<{ id: string }>("nodes.manage", async (_req, { params }) => {
  return Response.json(await leftOnNode(params.id));
});

/**
 * POST /api/nodes/<id>/remove — `{ leaveData }`: removes the node, its key
 * revoked first. Refused while servers or backups are on it, unless
 * `leaveData` is true. Answers with the commands that uninstall the runner.
 */
export const POST = withPermission<{ id: string }>("nodes.manage", async (req, { params, session }) => {
  const body = (await req.json().catch(() => null)) as { leaveData?: unknown } | null;
  if (!body || typeof body !== "object" || (body.leaveData !== undefined && typeof body.leaveData !== "boolean")) {
    return Response.json({ error: "The body is { leaveData: boolean }" }, { status: 400 });
  }
  const removed = await removeNode(params.id, session.userId, { leaveData: body.leaveData === true });
  return Response.json(removed, { headers: { "Cache-Control": "no-store" } });
});
