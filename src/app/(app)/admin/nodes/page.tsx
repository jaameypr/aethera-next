export const dynamic = "force-dynamic";

import { requirePermission } from "@/lib/auth/guards";
import { connectDB } from "@/lib/db/connection";
import { ProjectModel } from "@/lib/db/models/project";
import { listNodes, localHostRow } from "@/lib/nodes/node.service";
import { cloudnetSetup, cloudnetUpdateCommand, nodeSetup, updateCommand } from "@/lib/nodes/setup";
import { listFreeNetworks, listWaitingNetworks } from "@/lib/networks/network.service";
import { NodesPanel } from "@/components/admin/nodes-panel";

export default async function AdminNodesPage() {
  await requirePermission("nodes.manage");

  await connectDB();
  const [local, nodes, networks, waitingNetworks, projects] = await Promise.all([
    localHostRow(),
    listNodes(),
    listFreeNetworks(),
    listWaitingNetworks(),
    // What a node can be limited to: the projects, by key and name.
    ProjectModel.find().select("key name").sort({ name: 1 }).lean(),
  ]);
  const setup = nodeSetup();
  const cloudnet = cloudnetSetup();

  return (
    <NodesPanel
      initialLocal={local}
      initialNodes={nodes}
      setup={setup.ready ? { ready: true } : { ready: false, reason: setup.reason }}
      cloudnetSetup={cloudnet.ready ? { ready: true } : { ready: false, reason: cloudnet.reason }}
      initialNetworks={networks}
      initialWaitingNetworks={waitingNetworks}
      projects={projects.map((p) => ({ key: p.key, name: p.name }))}
      updateCommand={updateCommand()}
      cloudnetUpdateCommand={cloudnetUpdateCommand()}
    />
  );
}
