export const dynamic = "force-dynamic";

import { requirePermission } from "@/lib/auth/guards";
import { checkPermission } from "@/lib/services/permission-check";
import { listProjects } from "@/lib/services/project.service";
import { PanelMovePanel } from "@/components/admin/panel-move-panel";

/** Admin → System → Move this panel: prepare a move, or read the report of a restore. */
export default async function AdminPanelMovePage() {
  const session = await requirePermission("admin.system");
  // The page links to Admin → Nodes and to a server's page only for whoever
  // may open them: nodes.manage, and a member of the server's project.
  const [canManageNodes, projects] = await Promise.all([
    checkPermission(session.userId, "nodes.manage"),
    listProjects(session.userId),
  ]);
  return <PanelMovePanel viewer={{ canManageNodes, projects: projects.map((p) => p.key) }} />;
}
