"use client";

import { useState } from "react";
import Link from "next/link";
import { CheckCircle2, CircleSlash, Download, Loader2, RotateCcw, Trash2, XCircle } from "lucide-react";
import { BackupHostLabel, BackupNodeNote } from "@/components/backups/backup-host";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import type { BackupRow } from "@/lib/networks/network-backup-types";
import { isServiceName } from "@/lib/networks/service-names";
import { serviceTabHref } from "@/lib/networks/service-tabs";
import { backupErrorText } from "./disk-error-text";

const ROWS_AT_ONCE = 50;

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000_000],
  ["month", 2_592_000_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "2 hours ago", in the user's language. */
function relativeTime(iso: string, locale: string): string {
  const diff = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diff)) return "";
  const words = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const [unit, ms] = UNITS.find(([, size]) => Math.abs(diff) >= size) ?? ["second", 1000];
  return words.format(Math.round(diff / ms), unit as Intl.RelativeTimeFormatUnit);
}

export function absoluteTime(iso: string, locale: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

/** A backup's state, or that it is being put back. */
export const isRestoring = (b: BackupRow) => b.restore?.state === "running";
/** It is being made or put back: its service takes no other backup meanwhile. A removed node does neither any more. */
export const isWorking = (b: BackupRow) => !b.node.removed && (b.state === "creating" || isRestoring(b));

function StateBadge({ backup }: { backup: BackupRow }) {
  const { t } = useLocale();
  const state = isRestoring(backup) ? "restoring" : backup.state;
  const text = t(`networkBackups.state.${state}`);
  if (state === "creating" || state === "restoring") {
    return (
      <Badge variant="outline" className="gap-1.5 border-info/40 text-info">
        <span className="h-2 w-2 animate-pulse rounded-full bg-info motion-reduce:animate-none" aria-hidden />
        {text}
      </Badge>
    );
  }
  const [Icon, color] = (
    {
      ready: [CheckCircle2, "border-brand/40 text-brand"],
      failed: [XCircle, "border-destructive/40 text-destructive"],
      missing: [CircleSlash, "border-warning/40 text-warning"],
    } as const
  )[state];
  return (
    <Badge variant="outline" className={`gap-1 ${color}`}>
      <Icon className="h-3 w-3" aria-hidden /> {text}
    </Badge>
  );
}

interface RowActions {
  /** The id of the backup whose download was asked for, until the browser has its address. */
  fetching: string | null;
  onDownload: (backup: BackupRow) => void;
  onRestore: (backup: BackupRow) => void;
  onDelete: (backup: BackupRow) => void;
}

/**
 * The backups, the newest first (#61): each with what it is, what became of
 * it, and what can be done with it. `showService`: those of several services.
 */
export function BackupsList({
  networkKey,
  backups,
  showService,
  ...actions
}: RowActions & { networkKey: string; backups: BackupRow[]; showService: boolean }) {
  const { t } = useLocale();
  const [shown, setShown] = useState(ROWS_AT_ONCE);
  const left = backups.length - shown;
  return (
    <div className="space-y-2">
      <ul className="space-y-2" aria-label={t("networkBackups.title")}>
        {backups.slice(0, shown).map((backup) => (
          <li key={backup.id}>
            <Row networkKey={networkKey} backup={backup} showService={showService} {...actions} />
          </li>
        ))}
      </ul>
      {left > 0 && (
        <Button type="button" variant="outline" size="sm" onClick={() => setShown((n) => n + ROWS_AT_ONCE)}>
          {t("networkBackups.showMore", { count: left })}
        </Button>
      )}
    </div>
  );
}

function Row({
  networkKey,
  backup,
  showService,
  fetching,
  onDownload,
  onRestore,
  onDelete,
}: RowActions & { networkKey: string; backup: BackupRow; showService: boolean }) {
  const { t, locale } = useLocale();
  const { service: name, node } = backup;
  const when = absoluteTime(backup.createdAt, locale);
  const label = { name, when };
  const usable = backup.state === "ready" && node.reachable;
  const restoring = isRestoring(backup);
  return (
    <Card data-testid="backup-row" className="animate-fade-in motion-reduce:animate-none">
      <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-2 p-4">
        <div className="min-w-0 flex-1 basis-60 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-all text-sm font-medium">
              {!showService ? (
                when
              ) : isServiceName(name) ? (
                <Link
                  href={serviceTabHref(networkKey, name, "backups")}
                  className="focus-ring rounded-sm underline-offset-4 hover:underline"
                >
                  {name}
                </Link>
              ) : (
                name
              )}
            </span>
            <StateBadge backup={backup} />
          </div>
          <p className="break-words text-xs text-muted-foreground">
            <BackupHostLabel node={node} />
            {backup.size > 0 && ` · ${formatBytes(backup.size, 1)}`}
            {" · "}
            <time dateTime={backup.createdAt} title={when}>
              {relativeTime(backup.createdAt, locale)}
            </time>
            {backup.createdBy && ` · ${t("networkBackups.by", { user: backup.createdBy })}`}
          </p>
          {isWorking(backup) && (
            <div className="h-1.5 w-full max-w-md overflow-hidden rounded-full bg-info-muted" aria-hidden>
              <div className="h-full w-1/3 animate-shimmer rounded-full bg-gradient-to-r from-info/40 via-info to-info/40 bg-[length:200%_100%] motion-reduce:animate-none" />
            </div>
          )}
          <Notes backup={backup} />
        </div>
        <div className="ml-auto flex gap-1">
          {backup.state === "ready" && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={!usable || fetching !== null}
                aria-label={t("networkBackups.download", label)}
                title={t("networkBackups.download", label)}
                onClick={() => onDownload(backup)}
              >
                {fetching === backup.id ? (
                  <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
                ) : (
                  <Download className="h-4 w-4" aria-hidden />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={!usable || restoring}
                aria-label={t("networkBackups.restore", label)}
                title={t("networkBackups.restore", label)}
                onClick={() => onRestore(backup)}
              >
                <RotateCcw className="h-4 w-4" aria-hidden />
              </Button>
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="text-destructive hover:text-destructive"
            // Of one that is there, the archive goes too: only with its node. A record alone can always go.
            disabled={isWorking(backup) || (backup.state === "ready" && !node.reachable && !node.removed)}
            aria-label={t("networkBackups.delete", label)}
            title={t("networkBackups.delete", label)}
            onClick={() => onDelete(backup)}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/** What is worth knowing of a backup before it is used, and what became of its last restore. */
function Notes({ backup }: { backup: BackupRow }) {
  const { t, locale } = useLocale();
  const { state, restore, saved, skipped, cut } = backup;
  const when = restore ? absoluteTime(restore.at, locale) : "";
  const quiet = "text-xs text-muted-foreground";
  return (
    <>
      <BackupNodeNote node={backup.node} />
      {state === "failed" && <p className="text-xs text-destructive">{backupErrorText(backup.error, t)}</p>}
      {state === "missing" && <p className="text-xs text-warning">{t("networkBackups.missing")}</p>}
      {state === "ready" && saved === "unconfirmed" && <p className="text-xs text-warning">{t("networkBackups.saved.unconfirmed")}</p>}
      {state === "ready" && (saved === "stopped" || saved === "none") && <p className={quiet}>{t(`networkBackups.saved.${saved}`)}</p>}
      {state === "ready" && skipped > 0 && <p className={quiet}>{t(skipped === 1 ? "networkBackups.skippedOne" : "networkBackups.skipped", { count: skipped })}</p>}
      {state === "ready" && cut > 0 && <p className="text-xs text-warning">{t("networkBackups.cut", { count: cut })}</p>}
      {restore?.state === "running" && <p className="text-xs text-info">{t("networkBackups.restored.running")}</p>}
      {restore?.state === "done" && (
        <p className={quiet}>{t(restore.started === false ? "networkBackups.restored.doneStopped" : "networkBackups.restored.done", { when })}</p>
      )}
      {restore?.state === "failed" && (
        <p className="text-xs text-destructive">
          {t("networkBackups.restored.failed", {
            when,
            // While it was being put back, a busy node is a service that did not stop.
            why: restore.error === "BACKUP_BUSY" ? t("networkBackups.errors.notStopped") : backupErrorText(restore.error, t),
          })}
        </p>
      )}
      {restore?.state === "unknown" && <p className="text-xs text-warning">{t("networkBackups.restored.unknown", { when })}</p>}
      {restore?.left?.start && <p className="text-xs text-warning">{t("networkBackups.restored.leftStart")}</p>}
      {restore?.left?.maintenance && (
        <p className="break-words text-xs text-warning">{t("networkBackups.restored.leftMaintenance", { mode: restore.left.maintenance })}</p>
      )}
    </>
  );
}
