import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, badRequest, notFound } from "@/lib/api/errors";
import { restoreBackupViaWorker } from "@/lib/services/backup-strategy.service";
import { getServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import { assertBackupAccess } from "@/lib/services/backup-access";
import type { BackupComponent } from "@/lib/db/models/backup";

const VALID_COMPONENTS: BackupComponent[] = [
  "world",
  "config",
  "mods",
  "plugins",
  "datapacks",
];

export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const { backupId, serverId } = params;

    const server = await getServer(serverId);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.backups");
    // Rights on the target server do not include other servers' backups.
    await assertBackupAccess(backupId, session.userId);

    const body = await req.json();
    const components: BackupComponent[] = body.components;

    if (!Array.isArray(components) || components.length === 0) {
      throw badRequest("components must be a non-empty array");
    }

    for (const c of components) {
      if (!VALID_COMPONENTS.includes(c)) {
        throw badRequest(`Invalid component: ${c}`);
      }
    }

    const job = await restoreBackupViaWorker(backupId, serverId, components, session.userId);
    return Response.json({ jobId: job._id.toString(), status: job.status }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
