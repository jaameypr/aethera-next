export const dynamic = "force-dynamic";

import { requireNetworkPage } from "@/lib/networks/page-guard";
import { networkView } from "@/lib/networks/network-access";
import { DeleteNetworkSection } from "@/components/networks/delete-network-section";
import { NetworkSettingsForm } from "@/components/networks/network-settings-form";
import { checkPermission } from "@/lib/services/permission-check";

export default async function NetworkSettingsPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { session, access } = await requireNetworkPage(key, "network.settings");
  // Name, description and CloudNet version only: never the cluster id.
  const [network, canManageNodes] = await Promise.all([
    networkView(access),
    checkPermission(session.userId, "nodes.manage"),
  ]);
  return (
    <div className="space-y-6">
      <NetworkSettingsForm
        networkKey={network.key}
        name={network.name}
        description={network.description}
        cloudnetVersion={network.cloudnetVersion}
      />
      <DeleteNetworkSection networkKey={network.key} networkName={network.name} canManageNodes={canManageNodes} />
    </div>
  );
}
