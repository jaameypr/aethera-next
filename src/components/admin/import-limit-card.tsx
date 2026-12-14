"use client";

import { useState } from "react";
import { toast } from "sonner";
import { HardDriveDownload, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { setImportLimitAction } from "@/app/(app)/actions/admin";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";

const GiB = 1024 * 1024 * 1024;

/** What a user has against the import limit: imported backups, and uploads and downloads not imported yet. */
export interface ImportTotalView {
  stored: number;
  inProgress: number;
}

export interface ImportsView {
  /** Bytes each user may import in all; 0: imports are off. */
  limit: number;
  /** Whether the viewer may change the limit (admin.system). */
  canEditLimit: boolean;
  /** By user id. */
  totals: Record<string, ImportTotalView>;
}

/** A number of GiB as the field shows it: at most two decimals, no trailing zeros. */
function gibOf(bytes: number): string {
  return String(Math.round((bytes / GiB) * 100) / 100);
}

/** The most each user may import in all, and for who may set it, the field to change it. */
export function ImportLimitCard({ limit, canEditLimit, onSaved }: {
  limit: number;
  canEditLimit: boolean;
  onSaved(limit: number): void;
}) {
  const { t } = useLocale();
  const [value, setValue] = useState(gibOf(limit));
  const [busy, setBusy] = useState(false);

  const typed = value.trim();
  const gib = typed === "" ? NaN : Number(typed);
  const valid = Number.isFinite(gib) && gib >= 0;
  const bytes = valid ? Math.round(gib * GiB) : NaN;
  const changed = valid && bytes !== limit;

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    try {
      const saved = await setImportLimitAction(bytes);
      onSaved(saved);
      setValue(gibOf(saved));
      toast.success(t("admin.users.imports.saved"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("admin.users.imports.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex items-start gap-3">
          <HardDriveDownload className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
          <div className="space-y-1">
            <p className="font-medium">{t("admin.users.imports.title")}</p>
            <p className="text-sm text-muted-foreground">
              {limit === 0
                ? t("admin.users.imports.off")
                : t("admin.users.imports.limitText", { limit: formatBytes(limit) })}
            </p>
          </div>
        </div>
        {canEditLimit && (
          <div className="space-y-1.5">
            <Label htmlFor="import-limit">{t("admin.users.imports.label")}</Label>
            <div className="flex max-w-sm gap-2">
              <Input
                id="import-limit"
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                aria-invalid={!valid}
              />
              <Button type="button" variant="outline" disabled={busy || !changed} onClick={() => void save()}>
                {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                {t("admin.users.imports.save")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t("admin.users.imports.hint")}</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** One user's import total, against the limit. */
export function ImportTotalLine({ total, limit }: { total: ImportTotalView | undefined; limit: number }) {
  const { t } = useLocale();
  const stored = total?.stored ?? 0;
  const inProgress = total?.inProgress ?? 0;
  const over = stored + inProgress > limit;
  return (
    <p className={over ? "mt-1 text-xs text-warning" : "mt-1 text-xs text-muted-foreground"}>
      {t("admin.users.imports.total", { used: formatBytes(stored), limit: formatBytes(limit) })}
      {inProgress > 0 && ` · ${t("admin.users.imports.inProgress", { size: formatBytes(inProgress) })}`}
    </p>
  );
}
