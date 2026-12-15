import { getNetworkState } from "@/lib/networks/network-state";
import { stateFor } from "@/lib/networks/network-state-view";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/** GET /api/networks/<key>/state — the newest state of the network, as this member may see it. */
export const GET = withNetwork("network.view", async (_req, { access }) =>
  Response.json(stateFor(access, await getNetworkState(access.id)), { headers: { "Cache-Control": "no-store" } }),
);
