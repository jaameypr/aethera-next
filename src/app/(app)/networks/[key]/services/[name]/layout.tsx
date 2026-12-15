export const dynamic = "force-dynamic";

import { notFound } from "next/navigation";
import { ServiceFrame } from "@/components/networks/services/service-frame";
import { requireNetworkPage } from "@/lib/networks/page-guard";
import { serviceNameOf } from "@/lib/networks/service-names";

/**
 * Around every page of a service (#59): its name, state, buttons and tabs.
 * Each tab page checks its own permission as well. Whether there is such a
 * service is told by the frame, which keeps looking: a rotating one can end
 * at any time.
 */
export default async function ServiceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ key: string; name: string }>;
}) {
  const { key, name: segment } = await params;
  const { access } = await requireNetworkPage(key, "network.view");
  const name = serviceNameOf(segment);
  if (!name) notFound();
  return (
    <ServiceFrame key={name} networkKey={access.key} name={name} permissions={[...access.permissions]}>
      {children}
    </ServiceFrame>
  );
}
