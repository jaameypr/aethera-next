export const dynamic = "force-dynamic";

import { ServiceBackups } from "@/components/networks/services/network-backups";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/** The Backups tab of a static service (#61), for those with network.backups in its network. The frame around it knows the service. */
export default async function ServiceBackupsPage({ params }: { params: Promise<{ key: string; name: string }> }) {
  const { key } = await params;
  await requireNetworkPage(key, "network.backups");
  return <ServiceBackups />;
}
