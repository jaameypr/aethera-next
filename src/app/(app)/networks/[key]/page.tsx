export const dynamic = "force-dynamic";

import { notFound, redirect } from "next/navigation";
import { requireNetworkPage } from "@/lib/networks/page-guard";
import { networkTabHref, visibleTabs } from "@/lib/networks/tabs";

/** The network's first tab, until the diagram takes this page (#58). */
export default async function NetworkIndexPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { access } = await requireNetworkPage(key, "network.view");
  const first = visibleTabs(access.permissions)[0];
  if (!first) notFound();
  redirect(networkTabHref(access.key, first));
}
