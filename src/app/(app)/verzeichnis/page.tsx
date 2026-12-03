import Link from "next/link";
import { Upload, HardDrive, Files, ChevronRight } from "lucide-react";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/layout/page-header";
import { getServerT } from "@/lib/i18n/server";

export default async function VerzeichnisPage() {
  const { t } = await getServerT();

  const sections = [
    {
      href: "/verzeichnis/upload",
      icon: Upload,
      title: t("verzeichnis.upload.title"),
      description: t("verzeichnis.upload.description"),
    },
    {
      href: "/verzeichnis/backups",
      icon: HardDrive,
      title: t("verzeichnis.backups.title"),
      description: t("verzeichnis.backups.description"),
    },
    {
      href: "/verzeichnis/dateien",
      icon: Files,
      title: t("verzeichnis.files.title"),
      description: t("verzeichnis.files.description"),
    },
  ];

  return (
    <div className="space-y-8">
      <PageHeader
        title={t("verzeichnis.title")}
        description={t("verzeichnis.subtitle")}
      />

      <div className="grid gap-4 sm:grid-cols-3">
        {sections.map(({ href, icon: Icon, title, description }) => (
          <Link key={href} href={href} className="focus-ring group block rounded-xl">
            <Card interactive className="flex h-full items-start gap-4 p-5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-brand-muted text-brand">
                <Icon className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold leading-tight">{title}</p>
                <p className="mt-1 text-sm text-muted-foreground">{description}</p>
              </div>
              <ChevronRight
                aria-hidden
                className="spring-snappy mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-[translate,color] group-hover:translate-x-0.5 group-hover:text-foreground"
              />
            </Card>
          </Link>
        ))}
      </div>
    </div>
  );
}
