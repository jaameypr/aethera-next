import { localRouteOf, setLocalRoute } from "@/lib/networks/local-route.service";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import type { NetworkAccess } from "@/lib/networks/network-access";
import { checkPermission } from "@/lib/services/permission-check";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** The network's hostname as this user sees it; `setup` (ports, memory, commands, the rules around CloudNet) for who manages nodes; all null without a node there. */
async function answer(access: NetworkAccess, userId: string): Promise<Response> {
  const managesNodes = await checkPermission(userId, "nodes.manage");
  const found = await localRouteOf(access, managesNodes);
  return Response.json(
    {
      route: found?.route ?? null,
      setup: found?.setup ?? null,
      canChange: managesNodes && access.permissions.has("network.settings"),
    },
    { headers: NO_STORE },
  );
}

/** GET /api/networks/<key>/local-route — the hostname of the network's node on the panel's machine (#64). */
export const GET = withNetwork("network.view", async (_req, { session, access }) => answer(access, session.userId));

/** PUT /api/networks/<key>/local-route `{ name, proxyProtocol? }` — sets it. Logged. */
export const PUT = withNetwork(
  "network.settings",
  async (req, { session, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    await setLocalRoute(access, session.userId, { name: body.name, proxyProtocol: body.proxyProtocol });
    return answer(access, session.userId);
  },
  { global: "nodes.manage" },
);

/** DELETE /api/networks/<key>/local-route — takes it away. Logged. */
export const DELETE = withNetwork(
  "network.settings",
  async (_req, { session, access }) => {
    await setLocalRoute(access, session.userId, null);
    return answer(access, session.userId);
  },
  { global: "nodes.manage" },
);
