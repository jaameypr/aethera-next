import { withPermission } from "@/lib/auth/guards";
import { announceAgain } from "@/lib/services/panel-move.service";

export const dynamic = "force-dynamic";

/** POST /api/admin/panel-move/announce — the new address again, to the nodes that did not take it. */
export const POST = withPermission("admin.system", async () => Response.json(await announceAgain()), {
  duringMaintenance: true,
});
