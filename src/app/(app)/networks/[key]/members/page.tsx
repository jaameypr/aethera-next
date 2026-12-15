export const dynamic = "force-dynamic";

import { requireNetworkPage } from "@/lib/networks/page-guard";
import { NetworkMembersPanel } from "@/components/networks/network-members-panel";

export default async function NetworkMembersPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.view");
  return <NetworkMembersPanel networkKey={access.key} />;
}
