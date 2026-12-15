export const dynamic = "force-dynamic";

import { ServiceFiles } from "@/components/networks/services/service-files";
import { requireNetworkPage } from "@/lib/networks/page-guard";

/** The Files tab of a static service (#60), for those with network.files in its network. The frame around it knows the service. */
export default async function ServiceFilesPage({ params }: { params: Promise<{ key: string; name: string }> }) {
  const { key } = await params;
  await requireNetworkPage(key, "network.files");
  return <ServiceFiles />;
}
