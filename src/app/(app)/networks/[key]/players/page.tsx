export const dynamic = "force-dynamic";

import { requireNetworkPage } from "@/lib/networks/page-guard";
import { NetworkPlayersPanel } from "@/components/networks/network-players-panel";

export default async function NetworkPlayersPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.view");
  return <NetworkPlayersPanel networkKey={access.key} />;
}
