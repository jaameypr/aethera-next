export const dynamic = "force-dynamic";

import { requirePermission } from "@/lib/auth/guards";
import { PanelMovePanel } from "@/components/admin/panel-move-panel";

/** Admin → System → Move this panel: prepare a move, or read the report of a restore. */
export default async function AdminPanelMovePage() {
  await requirePermission("admin.system");
  return <PanelMovePanel />;
}
