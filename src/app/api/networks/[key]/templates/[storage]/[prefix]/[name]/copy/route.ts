import { errorResponse } from "@/lib/api/errors";
import { withNetwork } from "@/lib/networks/route";
import { copyTemplate } from "@/lib/networks/template-copy.service";
import { templatePlace } from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

type Params = { key: string; storage: string; prefix: string; name: string };

/**
 * POST ?node=<id> — the template as it is on that node replaces the one on
 * every other node of its cluster. Answers the names of those it was sent to
 * and of those that were away.
 */
export const POST = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  try {
    const place = await templatePlace(access, new URL(req.url).searchParams.get("node"), params);
    return Response.json(await copyTemplate(place, session.userId));
  } catch (error) {
    return errorResponse(error);
  }
});
