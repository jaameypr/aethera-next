export const dynamic = "force-dynamic";

import { NetworkServicesPanel } from "@/components/networks/services/services-panel";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/** The Services tab of a network (#59): for everyone who may see it. Who may start and stop is told by the role. */
export default async function ServicesPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.view");
  return <NetworkServicesPanel networkKey={access.key} canChange={access.permissions.has("network.services")} />;
}
