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
  /** The progress is what its node says now, not the last the panel saw. */
  live?: true;
  /** Whether its progress is said (only to who may see the server's backups). */
  detailed: boolean;
}

/** How often the page is asked again while the banner is shown: it goes once the node says the restore ended. */
const REFRESH_MS = 15_000;
/** The same while the node says how far the restore is. */
const REFRESH_LIVE_MS = 5_000;

/**
 * A restore into the server that its node may still run, which the panel
 * lost sight of (the node was away, or the panel restarted during it): the
 * server stays held back until the node says it has ended. It shows how far
 * the node says it is now, or the last the panel saw where the node cannot
 * say (it is away, or its runner is an older one). The page is asked again
 * while it is shown, so the banner goes (and the server may be started) once
 * the restore was released.
 */
export function RestoreOnNode({ restore, node }: { restore: RestoreOnNodeView; node: string }) {
  const { t, locale } = useLocale();
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), restore.live ? REFRESH_LIVE_MS : REFRESH_MS);
    return () => clearInterval(timer);
  }, [router, restore.live]);
  const time = (iso: string) =>
    new Date(iso).toLocaleString(locale === "de" ? "de-DE" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
  const progress = () => {
    const message = restore.message ?? "";
    if (restore.live) {
      return restore.percent !== null
        ? t("servers.restoreOnNode.now", { percent: restore.percent, message })
        : t("servers.restoreOnNode.noneYet");
    }
    return restore.percent !== null && restore.at
      ? t("servers.restoreOnNode.lastSeen", { percent: restore.percent, message, at: time(restore.at) })
      : t("servers.restoreOnNode.noneSeen");
  };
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
        <p className="text-muted-foreground">{t(restore.live ? "servers.restoreOnNode.descLive" : "servers.restoreOnNode.desc")}</p>
        {restore.live && restore.percent !== null && (
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={restore.percent}
            aria-label={t("servers.restoreOnNode.progressLabel")}
          >
            <div className="h-full bg-warning transition-[width]" style={{ width: `${restore.percent}%` }} />
          </div>
        )}
        {/* Not read out each time it changes. */}
        {restore.detailed && (
          <p className="text-xs text-muted-foreground" aria-live="off">
            {progress()}
          </p>
        )}
      </div>
    </div>
  );
}
