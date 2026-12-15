import { NetworkConsole } from "@/components/networks/network-console";
import { listNodesOfNetwork } from "@/lib/networks/network-nodes";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/**
 * The Console tab of a network (#57): the live console of its CloudNet node,
 * for those with network.node-console there (its owner and admins). The
 * stream and the command route check that again by themselves.
 */
export default async function ConsolePage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.node-console");
  const nodes = await listNodesOfNetwork(access.id);
  return (
    <NetworkConsole
      networkKey={access.key}
      nodes={nodes.filter((n) => n.state === "active").map(({ id, name, online }) => ({ id, name, online }))}
    />
  );
}
