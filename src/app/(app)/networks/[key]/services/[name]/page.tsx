export const dynamic = "force-dynamic";

import { notFound, redirect } from "next/navigation";
import { ServiceNoTabs } from "@/components/networks/services/service-frame";
import { requireNetworkPage } from "@/lib/networks/page-guard";
import { serviceNameOf } from "@/lib/networks/service-names";
import { serviceTabHref, visibleServiceTabs } from "@/lib/networks/service-tabs";

/** A service's first tab; for who may open none (a viewer), what the frame says of it and why there is no more. */
export default async function ServicePage({ params }: { params: Promise<{ key: string; name: string }> }) {
  const { key, name: segment } = await params;
  const { access } = await requireNetworkPage(key, "network.view");
  const name = serviceNameOf(segment);
  if (!name) notFound();
  // Those every service has: whether it is a static one is not asked here.
  const first = visibleServiceTabs(access.permissions, false)[0];
  if (first) redirect(serviceTabHref(access.key, name, first));
  return <ServiceNoTabs />;
}
