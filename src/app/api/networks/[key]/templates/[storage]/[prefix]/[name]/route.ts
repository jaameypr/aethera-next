import { errorResponse } from "@/lib/api/errors";
import { withNetwork } from "@/lib/networks/route";
import { removeTemplate, templatePlace } from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

type Params = { key: string; storage: string; prefix: string; name: string };

/** DELETE /api/networks/<key>/templates/<storage>/<prefix>/<name>?node=<id> — the template with all it holds. */
export const DELETE = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  try {
    const place = await templatePlace(access, new URL(req.url).searchParams.get("node"), params);
    await removeTemplate(place, session.userId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
