import { requireSession } from "@/lib/auth/guards";
import { CreateServerWizard } from "@/components/servers/CreateServerWizard";
import { getServerT } from "@/lib/i18n/server";
import { PageHeader } from "@/components/layout/page-header";

interface Props {
  params: Promise<{ key: string }>;
}

export default async function NewServerPage({ params }: Props) {
  const { key } = await params;
  await requireSession();
  const { t } = await getServerT();

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageHeader
        title={t("servers.create.pageTitle")}
        description={t("servers.create.projectLabel", { key })}
      />
      <CreateServerWizard projectKey={key} />
    </div>
  );
}
