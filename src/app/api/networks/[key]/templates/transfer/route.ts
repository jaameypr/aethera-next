import { errorResponse } from "@/lib/api/errors";
import { withNetwork } from "@/lib/networks/route";
import { transferNow } from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/templates/transfer?node=<id> — the large template
 * transfer the node has now, or null: while it runs, the node's CloudNet
 * answers everything else late. The page asks every few seconds; the panel
 * answers it itself.
 */
export const GET = withNetwork("network.templates", async (req, { access }) => {
  try {
    const node = new URL(req.url).searchParams.get("node");
    return Response.json({ transfer: await transferNow(access, node) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});
