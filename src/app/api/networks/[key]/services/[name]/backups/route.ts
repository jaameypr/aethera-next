import { errorResponse } from "@/lib/api/errors";
import { createServiceBackup } from "@/lib/networks/network-backups.service";
import { withNetwork } from "@/lib/networks/route";
import { servicePlace } from "@/lib/networks/service-disk";

export const dynamic = "force-dynamic";

/**
 * POST — starts a backup of the static service and answers its id (202); the
 * list says when it is there. GET /api/networks/<key>/backups?service= has
 * its backups.
 */
export const POST = withNetwork<{ key: string; name: string }>("network.backups", async (_req, { session, access, params }) => {
  try {
    return Response.json(await createServiceBackup(await servicePlace(access, params.name), session.userId), { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
