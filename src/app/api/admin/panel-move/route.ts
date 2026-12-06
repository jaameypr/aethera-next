import { withPermission } from "@/lib/auth/guards";
import { getPanelMoveView } from "@/lib/services/panel-move.service";

export const dynamic = "force-dynamic";

/** GET /api/admin/panel-move — the move of the panel: checks, what travels, the report of a restore. */
export const GET = withPermission("admin.system", async () => Response.json(await getPanelMoveView()));
