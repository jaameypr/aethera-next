import { errorResponse } from "@/lib/api/errors";
import { fileResponse } from "@/lib/networks/file-response";
import { withNetwork } from "@/lib/networks/route";
import { servicePathOf, servicePlace } from "@/lib/networks/service-disk";
import { checkServiceDownload, downloadServiceFile } from "@/lib/networks/service-files.service";

export const dynamic = "force-dynamic";

/**
 * GET ?path= — a file as it is, or a folder ("" for all of it) as a
 * .tar.gz. `check=1` says whether it may start now, as a browser shows
 * nothing of a refusal.
 */
export const GET = withNetwork<{ key: string; name: string }>("network.files", async (req, { session, access, params }) => {
  try {
    const query = new URL(req.url).searchParams;
    const path = servicePathOf(query.get("path"), { folderItself: true });
    const place = await servicePlace(access, params.name);
    if (query.get("check") === "1") {
      await checkServiceDownload(place, session.userId);
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }
    return fileResponse(await downloadServiceFile(place, session.userId, path));
  } catch (error) {
    return errorResponse(error);
  }
});
