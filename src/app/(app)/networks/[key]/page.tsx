export const dynamic = "force-dynamic";

import { NetworkDiagram } from "@/components/networks/diagram/network-diagram";
import { requireNetworkPage } from "@/lib/networks/page-guard";
import { visibleTabs } from "@/lib/networks/tabs";

/**
 * The network's start page (#58): its live state as diagrams and as a list,
 * for everyone who may see the network. The state comes by a stream that
 * checks the access by itself. What the page is told of the user is only for
 * what it offers: links to tabs they have, and a service's last log lines.
 */
export default async function NetworkPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { session, access } = await requireNetworkPage(key, "network.view");
  return (
    <NetworkDiagram
      networkKey={access.key}
      userId={session.userId}
      tabs={visibleTabs(access.permissions)}
      canReadLog={access.permissions.has("network.console")}
    />
  );
}
