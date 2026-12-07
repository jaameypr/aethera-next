import { withPermission } from "@/lib/auth/guards";
import { endMaintenance } from "@/lib/services/panel-move.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/panel-move/end — ends the panel's maintenance: cancels a
 * prepared move, or closes the report after a restore.
 */
export const POST = withPermission(
  "admin.system",
  async (_req, { session }) => Response.json(await endMaintenance(session.userId)),
  { duringMaintenance: true },
);
