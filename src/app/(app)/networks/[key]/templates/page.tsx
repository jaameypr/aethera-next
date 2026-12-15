import { NetworkTemplates } from "@/components/networks/network-templates";
import { listNodesOfNetwork } from "@/lib/networks/network-nodes";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/**
 * The Templates tab of a network (#60): what its services are made of, for
 * those with network.templates there. Every route behind it checks that
 * again by itself.
 */
export default async function TemplatesPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.templates");
  const nodes = await listNodesOfNetwork(access.id);
  return (
    <NetworkTemplates
      networkKey={access.key}
      nodes={nodes.filter((n) => n.state === "active").map(({ id, name, online }) => ({ id, name, online }))}
    />
  );
}
