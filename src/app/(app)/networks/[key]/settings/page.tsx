export const dynamic = "force-dynamic";

import { requireNetworkPage } from "@/lib/networks/page-guard";
import { networkView } from "@/lib/networks/network-access";
import { DeleteNetworkSection } from "@/components/networks/delete-network-section";
import { NetworkSettingsForm } from "@/components/networks/network-settings-form";

export default async function NetworkSettingsPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.settings");
  // Name, description and CloudNet version only: never the cluster id.
  const network = await networkView(access);
  return (
    <div className="space-y-6">
      <NetworkSettingsForm
        networkKey={network.key}
        name={network.name}
        description={network.description}
        cloudnetVersion={network.cloudnetVersion}
      />
      <DeleteNetworkSection networkKey={network.key} networkName={network.name} />
    </div>
  );
}
