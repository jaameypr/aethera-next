export const dynamic = "force-dynamic";

import { ServiceLogs } from "@/components/networks/services/service-logs";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/** The Logs tab of a service (#59): the last lines CloudNet keeps of it. The route checks the right again. */
export default async function ServiceLogsPage({ params }: { params: Promise<{ key: string; name: string }> }) {
  const { key } = await params;
  await requireNetworkPage(key, "network.console");
  return <ServiceLogs />;
}
