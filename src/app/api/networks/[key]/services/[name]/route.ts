import { withService } from "@/lib/networks/service-route";
import { networkServiceView } from "@/lib/networks/service-view";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/services/<name> — one service of this network.
 * Needs network.view, and network.services for its port. A name that is none here (any more) is answered with
 * `service: null`, which is no failure: rotating services end all the time.
 */
export const GET = withService("network.view", async (_req, { access, name }) =>
  Response.json(await networkServiceView(access, name)),
);
