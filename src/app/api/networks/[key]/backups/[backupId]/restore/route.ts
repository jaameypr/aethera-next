import { errorResponse } from "@/lib/api/errors";
import { restoreNetworkBackup } from "@/lib/networks/network-backups.service";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/** POST — starts putting the backup back into its service (202); the list says how it went. */
export const POST = withNetwork<{ key: string; backupId: string }>("network.backups", async (_req, { session, access, params }) => {
  try {
    await restoreNetworkBackup(access, params.backupId, session.userId);
    return Response.json({ ok: true }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
