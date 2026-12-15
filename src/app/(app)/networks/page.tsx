export const dynamic = "force-dynamic";

import Link from "next/link";
import { Network, Plus } from "lucide-react";
import { requireSession } from "@/lib/auth/guards";
import { checkPermission } from "@/lib/services/permission-check";
import { networksOpenTo } from "@/lib/networks/network-access";
import { nodeCountsByNetwork } from "@/lib/networks/network-nodes";
import { NetworkCard } from "@/components/networks/network-card";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/layout/page-header";
import { getServerT } from "@/lib/i18n/server";

/**
 * The user's own networks (#57): the ones it owns or is a member of, and no
 * other, whatever its global permissions. The link to make one shows only to
 * who holds networks.create.
 */
export default async function NetworksPage() {
  const session = await requireSession();
  const { t } = await getServerT();
  const [networks, canCreate, counts] = await Promise.all([
    networksOpenTo(session.userId),
    checkPermission(session.userId, "networks.create"),
    nodeCountsByNetwork(),
  ]);

  const create = canCreate ? (
    <Button asChild className="shadow-z1">
      <Link href="/networks/new">
        <Plus className="mr-1.5 h-4 w-4" />
        {t("networks.list.new")}
      </Link>
    </Button>
  ) : null;

  return (
    <div className="space-y-8">
      <PageHeader
        title={t("networks.list.title")}
        description={
          networks.length === 0
            ? undefined
            : networks.length === 1
              ? t("networks.list.subtitleOne")
              : t("networks.list.subtitle", { count: networks.length })
        }
        actions={create}
      />

      {networks.length === 0 ? (
        <EmptyState
          icon={<Network className="h-6 w-6" />}
          title={t("networks.list.noNetworksDesc")}
          description={canCreate ? t("networks.list.noNetworksHint") : t("networks.list.noNetworksHintNoCreate")}
          action={create ?? undefined}
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {networks.map((n) => {
            const count = counts.get(n.id) ?? { nodes: 0, online: 0 };
            return (
              <NetworkCard
                key={n.key}
                networkKey={n.key}
                name={n.name}
                description={n.description}
                role={n.role}
                nodes={count.nodes}
                online={count.online}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
