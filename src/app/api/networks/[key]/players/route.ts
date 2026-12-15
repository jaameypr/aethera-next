import { errorResponse } from "@/lib/api/errors";
import { withNetwork } from "@/lib/networks/route";
import { playersView } from "@/lib/networks/players.service";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/players — who is online in this network, from its
 * state, and the servers a player may be sent to. A viewer gets the list;
 * `canAct` says whether the user may also kick and send (the routes under
 * it ask for that on their own).
 */
export const GET = withNetwork("network.view", async (_req, { access }) => {
  try {
    return Response.json(await playersView(access), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const refused = errorResponse(error);
    refused.headers.set("Cache-Control", "no-store");
    return refused;
  }
});
