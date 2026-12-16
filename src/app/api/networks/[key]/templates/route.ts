import { errorResponse } from "@/lib/api/errors";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { listTemplates, makeTemplate, templatePlace } from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

// The templates of a network, as one of its nodes (`node`) has them. A
// template is code the network's services run: all of it needs
// network.templates there.

/** GET /api/networks/<key>/templates?node=<id> — the node's template storages with their templates. */
export const GET = withNetwork("network.templates", async (req, { access }) => {
  try {
    const node = new URL(req.url).searchParams.get("node");
    return Response.json(await listTemplates(access, node), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

/** POST /api/networks/<key>/templates `{ node, storage, prefix, name }` — makes an empty template. */
export const POST = withNetwork("network.templates", async (req, { session, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    const { node, storage, prefix, name } = body;
    await makeTemplate(await templatePlace(access, node, { storage, prefix, name }), session.userId);
    return Response.json({ ok: true }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});
