"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { AlertTriangle, ArrowRight } from "lucide-react";
import { useLocale } from "@/context/locale-context";
import type { MaintenanceNotice } from "@/lib/panel-move/types";

const noopSubscribe = () => () => {};

/**
 * The notice every page shows while the panel is in maintenance (a move is
 * prepared, or a restore waits to be checked). Nothing renders without one.
 */
export function MaintenanceBanner({
  notice,
  canManage,
}: {
  notice: MaintenanceNotice | null;
  /** `admin.system`: may open the move page and end the maintenance. */
  canManage: boolean;
}) {
  const { t, locale } = useLocale();
  // The time is shown in the browser's zone only, so the server's never flashes first.
  const inBrowser = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  if (!notice) return null;

  const since = inBrowser
    ? new Date(notice.since).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
    : null;

  return (
    <div
      role="status"
      data-testid="maintenance-banner"
      data-reason={notice.reason}
      className="mb-6 flex flex-col gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm sm:flex-row sm:items-center"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-foreground">
            {t("maintenance.title")}
            {since && <span className="font-normal text-muted-foreground"> · {t("maintenance.since", { time: since })}</span>}
          </p>
          <p className="text-muted-foreground">{t(`maintenance.reasons.${notice.reason}`)}</p>
        </div>
      </div>
      {canManage && (
        <Link
          href="/admin/panel-move"
          className="focus-ring inline-flex shrink-0 items-center gap-1.5 self-start rounded-md border border-warning/40 bg-card px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent sm:self-center"
        >
          {t("maintenance.manage")}
          <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}
