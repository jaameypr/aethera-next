export const dynamic = "force-dynamic";

import { requireNetworkPage } from "@/lib/networks/page-guard";
import { visibleTabs } from "@/lib/networks/tabs";
import { NetworkTabs } from "@/components/networks/network-tabs";
import { RoleBadge } from "@/components/networks/network-card";
import { CrumbLabel } from "@/components/layout/crumbs";
import { PageHeader } from "@/components/layout/page-header";
import { Badge } from "@/components/ui/badge";

/**
 * Around every page of a network (#57): who has no access to it gets
 * notFound() before anything is drawn. Each tab page checks its own
 * permission as well.
 */
export default async function NetworkLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ key: string }>;
}) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.view");

  return (
    <div className="space-y-6">
      <CrumbLabel segment={access.key} label={access.name} />
      <PageHeader
        title={access.name}
        badge={
          <>
            <Badge variant="outline" className="font-mono font-medium">
              {access.key}
            </Badge>
            <RoleBadge role={access.role} />
          </>
        }
      />
      <NetworkTabs networkKey={access.key} tabs={visibleTabs(access.permissions)} />
      {children}
    </div>
  );
}
