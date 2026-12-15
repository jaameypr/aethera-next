import { connectNode } from "@/lib/networks/cluster-connect";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /api/networks/<key>/nodes/<nodeId>/connect `{ restart: true }` —
 * connects the node with the network's other ones as one cluster, or
 * connects it again. It restarts its CloudNet, and that of the network's
 * first node when this is the second, so the caller confirms that. Only
 * started here (202); GET …/cluster says how far it is.
 */
export const POST = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (req, { session, params, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    const node = await nodeOfNetwork(access, params.nodeId);
    if (body.restart !== true) {
      return Response.json(
        { error: "This restarts CloudNet: confirm it with restart: true", code: "CLUSTER_RESTART_UNCONFIRMED" },
        { status: 400, headers: NO_STORE },
      );
    }
    await connectNode(access.id, node.id, session.userId);
    return Response.json({ ok: true }, { status: 202, headers: NO_STORE });
  },
  { global: "nodes.manage" },
);
