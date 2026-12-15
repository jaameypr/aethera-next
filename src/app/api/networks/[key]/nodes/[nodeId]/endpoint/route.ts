import { setNodeEndpoint } from "@/lib/networks/cluster-view";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/**
 * PUT /api/networks/<key>/nodes/<nodeId>/endpoint `{ host, port? }` — where
 * the network's other nodes reach this one's WireGuard: an IP address, and
 * the port it arrives at if that is another than 51820 (a router's port
 * forwarding). `{ host: null }`: again the address it calls the panel from.
 * Answers `told`: whether the cluster is being told of it now.
 */
export const PUT = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (req, { session, params, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    const node = await nodeOfNetwork(access, params.nodeId);
    const told = await setNodeEndpoint(access.id, node.id, session.userId, body.host === null ? null : body);
    return Response.json(told, { headers: { "Cache-Control": "no-store" } });
  },
  { global: "nodes.manage" },
);
