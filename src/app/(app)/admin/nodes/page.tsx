export const dynamic = "force-dynamic";

import { requirePermission } from "@/lib/auth/guards";
import { connectDB } from "@/lib/db/connection";
import { ProjectModel } from "@/lib/db/models/project";
import { listNodes, localHostRow } from "@/lib/nodes/node.service";
import { cloudnetUpdateCommand, nodeSetup, updateCommand } from "@/lib/nodes/setup";
import { getNetworksOverview } from "@/lib/networks/network-state";
import { NodesPanel } from "@/components/admin/nodes-panel";

export default async function AdminNodesPage() {
  await requirePermission("nodes.manage");

  await connectDB();
  const [local, nodes, projects, networks] = await Promise.all([
    localHostRow(),
    listNodes(),
    // What a node can be limited to: the projects, by key and name.
    ProjectModel.find().select("key name").sort({ name: 1 }).lean(),
    // For the overview: the list of nodes is there without it.
    getNetworksOverview().catch((err) => {
      console.warn("[networks] The overview of the networks could not be read:", err);
      return [];
    }),
  ]);
  const setup = nodeSetup();

  return (
    <NodesPanel
      initialLocal={local}
      initialNodes={nodes}
      setup={setup.ready ? { ready: true } : { ready: false, reason: setup.reason }}
      projects={projects.map((p) => ({ key: p.key, name: p.name }))}
      updateCommand={updateCommand()}
      networks={networks}
      cloudnetUpdateCommand={cloudnetUpdateCommand()}
    />
  );
}
