import { errorResponse } from "@/lib/api/errors";
import { fileResponse } from "@/lib/networks/file-response";
import { checkBackupDownload, downloadNetworkBackup } from "@/lib/networks/network-backups.service";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/** GET — the archive; `check=1` says whether it may start now, as a browser shows nothing of a refusal. */
export const GET = withNetwork<{ key: string; backupId: string }>("network.backups", async (req, { session, access, params }) => {
  try {
    if (new URL(req.url).searchParams.get("check") === "1") {
      await checkBackupDownload(access, params.backupId, session.userId);
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }
    return fileResponse(await downloadNetworkBackup(access, params.backupId, session.userId));
  } catch (error) {
    return errorResponse(error);
  }
});
