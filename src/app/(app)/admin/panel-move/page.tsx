export const dynamic = "force-dynamic";

import { requirePermission } from "@/lib/auth/guards";
import { checkPermission } from "@/lib/services/permission-check";
import { serversOpenTo } from "@/lib/services/server-access";
import { PanelMovePanel } from "@/components/admin/panel-move-panel";

/** Admin → System → Move this panel: prepare a move, or read the report of a restore. */
export default async function AdminPanelMovePage() {
  const session = await requirePermission("admin.system");
  // The page links to Admin → Nodes and to a server's page only for whoever
  // may open them: nodes.manage, and canAccessServer's rule (a member of the
  // server's project, or one it was given to on its own).
  const [canManageNodes, open] = await Promise.all([
    checkPermission(session.userId, "nodes.manage"),
    serversOpenTo(session.userId),
  ]);
  return <PanelMovePanel viewer={{ canManageNodes, ...open }} />;
}
