import { pieceError } from "@/lib/api/upload-pieces";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { finishTemplateUpload } from "@/lib/networks/template-uploads.service";
import { templatePlace } from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

type Params = { key: string; storage: string; prefix: string; name: string; uploadId: string };

/**
 * POST ?node= `{ path }` for a file, `{}` for a zip — an upload that is whole
 * is put in place by a job: the answer names it (202), the browser follows it.
 */
export const POST = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    const place = await templatePlace(access, new URL(req.url).searchParams.get("node"), params);
    return Response.json(await finishTemplateUpload(place, session.userId, params.uploadId, body), { status: 202 });
  } catch (error) {
    return pieceError(error);
  }
});
