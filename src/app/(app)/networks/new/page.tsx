export const dynamic = "force-dynamic";

import { requirePermission } from "@/lib/auth/guards";
import { checkPermission } from "@/lib/services/permission-check";
import { cloudnetSetup } from "@/lib/nodes/setup";
import { NetworkWizard, type CloudnetSetupView } from "@/components/networks/network-wizard";
import { PageHeader } from "@/components/layout/page-header";
import { getServerT } from "@/lib/i18n/server";

/**
 * The wizard that makes a network (#57). Making one needs networks.create;
 * adding its first node needs the global nodes.manage as well, and a panel
 * that is set up for CloudNet. The wizard gets neither the panel's address
 * nor its runner pin: only whether it is ready, and why not.
 */
export default async function NewNetworkPage() {
  const session = await requirePermission("networks.create");
  const { t } = await getServerT();
  const canAddNode = await checkPermission(session.userId, "nodes.manage");
  const full = cloudnetSetup();
  const setup: CloudnetSetupView = full.ready ? { ready: true } : { ready: false, reason: full.reason };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageHeader title={t("networks.wizard.title")} description={t("networks.wizard.description")} />
      <NetworkWizard canAddNode={canAddNode} setup={setup} />
    </div>
  );
}
