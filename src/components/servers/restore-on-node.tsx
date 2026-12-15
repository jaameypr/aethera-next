"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { DatabaseBackup } from "lucide-react";
import { useLocale } from "@/context/locale-context";

/** RestoreLeftToNode as the server page gets it. */
export interface RestoreOnNodeView {
  since: string;
  percent: number | null;
  message: string | null;
  at: string | null;
  /** Whether its progress is said (only to who may see the server's backups). */
  detailed: boolean;
}

/** How often the page is asked again while the banner is shown: it goes once the node says the restore ended. */
const REFRESH_MS = 15_000;

/**
 * A restore into the server that its node may still run, which the panel
 * lost sight of (the node was away, or the panel restarted during it): the
 * server stays held back until the node says it has ended. The panel shows
 * the last progress it saw; it cannot follow the restore again until the
 * node can send it again. The page is asked again while it is shown, so the
 * banner goes (and the server may be started) once the restore was released.
 */
export function RestoreOnNode({ restore, node }: { restore: RestoreOnNodeView; node: string }) {
  const { t, locale } = useLocale();
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [router]);
  const time = (iso: string) =>
    new Date(iso).toLocaleString(locale === "de" ? "de-DE" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
  return (
    <div
      role="status"
      data-testid="restore-on-node"
      className="mb-4 flex gap-3 rounded-lg border border-warning/40 bg-warning-muted p-3 text-sm"
    >
      <DatabaseBackup className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
      <div className="min-w-0 space-y-1">
        <p className="font-medium text-foreground">
          {t("servers.restoreOnNode.title", { node, since: time(restore.since) })}
        </p>
        <p className="text-muted-foreground">{t("servers.restoreOnNode.desc")}</p>
        {restore.detailed && (
          <p className="text-xs text-muted-foreground">
            {restore.percent !== null && restore.at
              ? t("servers.restoreOnNode.lastSeen", {
                  percent: restore.percent,
                  message: restore.message ?? "",
                  at: time(restore.at),
                })
              : t("servers.restoreOnNode.noneSeen")}
          </p>
        )}
      </div>
    </div>
  );
}
