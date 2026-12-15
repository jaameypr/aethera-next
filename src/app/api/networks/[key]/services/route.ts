import { errorResponse } from "@/lib/api/errors";
import { withNetwork } from "@/lib/networks/route";
import { listNetworkServices } from "@/lib/networks/service-view";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/services — every service of this network with its
 * state, for everyone who may see the network. Needs network.view; the
 * services' ports come only with network.services.
 */
export const GET = withNetwork("network.view", async (_req, { access }) => {
  try {
    return Response.json(await listNetworkServices(access), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});
