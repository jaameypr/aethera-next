import { startNetworkCloudnetUpdate } from "@/lib/networks/cloudnet-update";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/**
 * POST /api/networks/<key>/cloudnet-update `{ version }` — updates CloudNet
 * on all nodes of the network, one after another: each stops with all its
 * services. Answers once it is begun; the Nodes tab follows it (GET nodes).
 */
export const POST = withNetwork(
  "network.view",
  async (req, { session, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    await startNetworkCloudnetUpdate(access, session.userId, body.version);
    return Response.json({ state: "updating" }, { status: 202, headers: { "Cache-Control": "no-store" } });
  },
  { global: "nodes.manage" },
);
