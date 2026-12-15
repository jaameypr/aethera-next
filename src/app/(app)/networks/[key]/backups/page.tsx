import { NetworkBackups } from "@/components/networks/services/network-backups";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/**
 * The Backups tab of a network (#61): those of all its static services, for
 * those with network.backups there. How many are kept is set by who may
 * change the network's settings.
 */
export default async function NetworkBackupsPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.backups");
  return <NetworkBackups networkKey={access.key} canSetRule={access.permissions.has("network.settings")} />;
}
