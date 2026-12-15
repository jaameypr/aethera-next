import { sayToJob } from "@/lib/networks/cluster-job";
import { removalOf, removeFromNetwork } from "@/lib/networks/cluster-remove";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** GET /api/networks/<key>/nodes/<nodeId>/removal — the services on the node, and whether they can go on elsewhere. */
export const GET = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (_req, { params, access }) => {
    const node = await nodeOfNetwork(access, params.nodeId);
    return Response.json(await removalOf(access.id, node.id), { headers: NO_STORE });
  },
  { global: "nodes.manage" },
);

/**
 * POST …/removal `{ action: "start", wait }` — removes the node: with `wait`
 * once its services have ended. `{ action: "now" }` ends that wait, and
 * `{ action: "cancel" }` keeps the node after all. Only started here (202).
 */
export const POST = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (req, { session, params, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    const node = await nodeOfNetwork(access, params.nodeId);
    const { action, wait } = body;
    if (action === "start" && typeof wait === "boolean") {
      await removeFromNetwork(access.id, node.id, session.userId, { wait });
    } else if (action === "now" || action === "cancel") {
      if (!(await sayToJob(access.id, node.id, action, session.userId))) {
        return Response.json(
          { error: "Nothing waits for this node's services", code: "CLUSTER_NOT_REMOVING" },
          { status: 409, headers: NO_STORE },
        );
      }
    } else {
      return Response.json({ error: 'action is "start" (with wait), "now" or "cancel"' }, { status: 400, headers: NO_STORE });
    }
    return Response.json({ ok: true }, { status: 202, headers: NO_STORE });
  },
  { global: "nodes.manage" },
);
