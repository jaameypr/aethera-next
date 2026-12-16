export const dynamic = "force-dynamic";

import { ServiceConsole } from "@/components/networks/services/service-console";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/** The Console tab of a service (#59). The stream and the command route check the right again by themselves. */
export default async function ServiceConsolePage({ params }: { params: Promise<{ key: string; name: string }> }) {
  const { key } = await params;
  const { session } = await requireNetworkPage(key, "network.console");
  return <ServiceConsole userId={session.userId} />;
}
