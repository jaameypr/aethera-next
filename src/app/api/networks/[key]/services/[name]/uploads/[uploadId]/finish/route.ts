import { pieceError } from "@/lib/api/upload-pieces";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { servicePlace } from "@/lib/networks/service-disk";
import { finishServiceUpload } from "@/lib/networks/service-uploads.service";

export const dynamic = "force-dynamic";

/**
 * POST `{ path }` — an upload that is whole is put in place by a job: the
 * answer names it (202), the browser follows it.
 */
export const POST = withNetwork<{ key: string; name: string; uploadId: string }>(
  "network.files",
  async (req, { session, access, params }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    try {
      const place = await servicePlace(access, params.name);
      return Response.json(await finishServiceUpload(place, session.userId, params.uploadId, body), { status: 202 });
    } catch (error) {
      return pieceError(error);
    }
  },
);
