import { revokeNode } from "@/lib/nodes/node.service";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/**
 * POST /api/networks/<key>/nodes/<nodeId>/revoke — takes the node's key away.
 * Only a node of this network: any other id is 404, and nothing is done.
 */
export const POST = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (_req, { session, params, access }) => {
    const node = await nodeOfNetwork(access, params.nodeId);
    await revokeNode(node.id, session.userId);
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  },
  { global: "nodes.manage" },
);
