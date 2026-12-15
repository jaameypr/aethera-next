export const dynamic = "force-dynamic";

import { requireNetworkPage } from "@/lib/networks/page-guard";
import { NetworkNodesPanel } from "@/components/networks/network-nodes-panel";

export default async function NetworkNodesPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.view");
  return <NetworkNodesPanel networkKey={access.key} canUseTemplates={access.permissions.has("network.templates")} />;
}
