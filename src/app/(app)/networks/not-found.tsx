import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/layout/page-header";
import { getServerT } from "@/lib/i18n/server";

/** One page for a network that does not exist and one the user is not in: it must not tell which. */
export default async function NetworkNotFound() {
  const { t } = await getServerT();
  return (
    <div className="space-y-6">
      <PageHeader title={t("networks.notFound.title")} description={t("networks.notFound.text")} />
      <Button asChild variant="outline">
        <Link href="/networks">{t("networks.notFound.back")}</Link>
      </Button>
    </div>
  );
}
