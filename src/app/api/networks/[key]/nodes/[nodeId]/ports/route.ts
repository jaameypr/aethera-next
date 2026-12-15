import { portsFailure } from "@/lib/api/ports-answer";
import { closeNodePort, listNodePorts, openNodePort } from "@/lib/nodes/cloudnet.service";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/networks/<key>/nodes/<nodeId>/ports — the ports open on a node of
 * this network. Every handler here first binds the node to the network: a
 * node of another network is 404 and is never asked.
 */
export const GET = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (req, { params, access }) => {
    try {
      const node = await nodeOfNetwork(access, params.nodeId);
      return Response.json(await listNodePorts(node.id, req.signal), { headers: NO_STORE });
    } catch (error) {
      return portsFailure(error);
    }
  },
  { global: "nodes.manage" },
);

/** POST …/ports `{ port, proto }` — opens a port on the node's firewall. Audited. */
export const POST = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (req, { params, session, access }) => {
    const body = await req.json().catch(() => null);
    try {
      const node = await nodeOfNetwork(access, params.nodeId);
      return Response.json(await openNodePort(node.id, body, session.userId, req.signal), { headers: NO_STORE });
    } catch (error) {
      return portsFailure(error);
    }
  },
  { global: "nodes.manage" },
);

/** DELETE …/ports `{ port, proto }` — closes a port the panel opened. Audited. */
export const DELETE = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (req, { params, session, access }) => {
    const body = await req.json().catch(() => null);
    try {
      const node = await nodeOfNetwork(access, params.nodeId);
      return Response.json(await closeNodePort(node.id, body, session.userId, req.signal), { headers: NO_STORE });
    } catch (error) {
      return portsFailure(error);
    }
  },
  { global: "nodes.manage" },
);
