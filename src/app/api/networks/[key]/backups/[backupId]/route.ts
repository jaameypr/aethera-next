import { errorResponse } from "@/lib/api/errors";
import { removeNetworkBackup } from "@/lib/networks/network-backups.service";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/** DELETE /api/networks/<key>/backups/<id> — the archive on its node, and what the panel knows of it. */
export const DELETE = withNetwork<{ key: string; backupId: string }>("network.backups", async (_req, { session, access, params }) => {
  try {
    await removeNetworkBackup(access, params.backupId, session.userId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
