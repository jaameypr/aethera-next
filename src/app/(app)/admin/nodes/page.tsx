export const dynamic = "force-dynamic";

import { requirePermission } from "@/lib/auth/guards";
import { listNodes, localHostRow } from "@/lib/nodes/node.service";
import { nodeSetup } from "@/lib/nodes/setup";
import { NodesPanel } from "@/components/admin/nodes-panel";

export default async function AdminNodesPage() {
  await requirePermission("nodes.manage");

  const [local, nodes] = await Promise.all([localHostRow(), listNodes()]);
  const setup = nodeSetup();

  return (
    <NodesPanel
      initialLocal={local}
      initialNodes={nodes}
      setup={setup.ready ? { ready: true } : { ready: false, reason: setup.reason }}
    />
  );
}
