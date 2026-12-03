import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Shield, Users, FolderKanban } from "lucide-react";
import { getServerT } from "@/lib/i18n/server";
import { Logo } from "@/components/layout/logo";

export default async function LandingPage() {
  const { t } = await getServerT();

  const features = [
    { icon: FolderKanban, title: t("landing.feature1Title"), description: t("landing.feature1Desc") },
    { icon: Users, title: t("landing.feature2Title"), description: t("landing.feature2Desc") },
    { icon: Shield, title: t("landing.feature3Title"), description: t("landing.feature3Desc") },
  ];

  return (
    <div className="relative flex min-h-dvh flex-col">
      {/* Floating glass bar */}
      <header className="sticky top-0 z-20 p-3">
        <div className="glass-thin mx-auto flex h-14 max-w-5xl items-center justify-between rounded-xl pl-3 pr-2">
          <span className="flex items-center gap-2.5">
            <Logo size={32} className="rounded-[9px] shadow-z1" />
            <span className="text-[1.0625rem] font-semibold tracking-tight">
              {t("landing.appName")}
            </span>
          </span>
          <Button asChild variant="ghost" size="sm">
            <Link href="/login">{t("landing.signIn")}</Link>
          </Button>
        </div>
      </header>

      <main className="flex flex-1 flex-col items-center justify-center px-4 pb-16 pt-10 text-center">
        <Logo size={96} priority className="animate-in rounded-[1.75rem] shadow-z4" />
        <h1 className="mt-9 max-w-3xl text-4xl font-semibold leading-[1.08] tracking-tight text-foreground sm:text-6xl">
          {t("landing.heroTitle")}
        </h1>
        <p className="mt-5 max-w-xl text-lg text-muted-foreground">
          {t("landing.heroDesc")}
        </p>
        <Button asChild size="lg" variant="brand" className="mt-9">
          <Link href="/login">{t("landing.getStarted")}</Link>
        </Button>

        <Card className="mt-16 grid w-full max-w-4xl divide-y divide-border text-left sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {features.map(({ icon: Icon, title, description }) => (
            <div key={title} className="p-6">
              <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-brand-muted text-brand">
                <Icon className="h-5 w-5" />
              </div>
              <h2 className="font-semibold text-foreground">{title}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{description}</p>
            </div>
          ))}
        </Card>
      </main>

      <footer className="pb-6 text-center text-sm text-muted-foreground">
        {t("landing.footer")}
      </footer>
    </div>
  );
}
