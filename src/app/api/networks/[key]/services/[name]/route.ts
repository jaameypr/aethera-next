import { errorResponse } from "@/lib/api/errors";
import { withNetwork } from "@/lib/networks/route";
import { serviceNameOf } from "@/lib/networks/service-names";
import { networkServiceView } from "@/lib/networks/service-view";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/networks/<key>/services/<name> — one service of this network.
 * Needs network.view. A name that is none here (any more) is answered with
 * `service: null`, which is no failure: rotating services end all the time.
 */
export const GET = withNetwork<{ key: string; name: string }>("network.view", async (_req, { access, params }) => {
  const name = serviceNameOf(params.name);
  if (!name) return Response.json({ error: "Service not found", code: "SERVICE_GONE" }, { status: 404, headers: NO_STORE });
  try {
    return Response.json(await networkServiceView(access.id, name), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
});
