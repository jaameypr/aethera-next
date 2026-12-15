"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Loader2, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import { BACKUP_DAYS_MAX, BACKUP_KEEP_MAX, type BackupRule } from "@/lib/networks/network-backup-types";
import { backupErrorText, codeOf } from "./disk-error-text";

/** How many backups are kept, in a sentence. */
export function RuleText({ rule }: { rule: BackupRule }) {
  const { t } = useLocale();
  const { keep, days } = rule;
  const limits = keep !== null && days !== null ? "both" : keep !== null ? "keepOnly" : days !== null ? "daysOnly" : "all";
  const key = days === 1 ? `${limits}One` : limits;
  return <p className="text-sm text-muted-foreground">{t(`networkBackups.rule.${key}`, { keep: keep ?? 0, days: days ?? 0 })}</p>;
}

/** What a field says: null for an empty one, undefined for no number the panel takes. */
function limitOf(text: string, max: number): number | null | undefined {
  if (text.trim() === "") return null;
  const value = /^\d{1,5}$/.test(text.trim()) ? Number(text) : NaN;
  return value >= 1 && value <= max ? value : undefined;
}

/**
 * How many backups the network keeps of each static service (#61), for who
 * may change its settings. It is applied after the next backup, so saving it
 * deletes nothing by itself.
 */
export function BackupRuleForm({ networkKey, rule, onSaved }: { networkKey: string; rule: BackupRule; onSaved: () => void }) {
  const { t } = useLocale();
  const [keep, setKeep] = useState(rule.keep === null ? "" : String(rule.keep));
  const [days, setDays] = useState(rule.days === null ? "" : String(rule.days));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const wanted = { keep: limitOf(keep, BACKUP_KEEP_MAX), days: limitOf(days, BACKUP_DAYS_MAX) };
  const usable = wanted.keep !== undefined && wanted.days !== undefined;
  const changed = wanted.keep !== rule.keep || wanted.days !== rule.days;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!usable || !changed || busy) return;
    setBusy(true);
    setProblem(null);
    const res = await fetch(`/api/networks/${networkKey}/backups`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(wanted),
    }).catch(() => null);
    if (res?.ok) {
      toast.success(t("networkBackups.rule.savedText"));
      onSaved();
    } else {
      setProblem(backupErrorText(await codeOf(res), t));
    }
    setBusy(false);
  }

  const field = (id: "keep" | "days", value: string, set: (text: string) => void, max: number) => {
    const wrong = wanted[id] === undefined;
    return (
      <div className="min-w-0 flex-1 basis-40 space-y-1.5">
        <Label htmlFor={`backup-rule-${id}`}>{t(`networkBackups.rule.${id}`)}</Label>
        <Input
          id={`backup-rule-${id}`}
          value={value}
          inputMode="numeric"
          autoComplete="off"
          maxLength={5}
          aria-invalid={wrong}
          aria-describedby={`backup-rule-${id}-hint`}
          onChange={(e) => set(e.target.value)}
        />
        <p id={`backup-rule-${id}-hint`} className={wrong ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
          {wrong ? t("networkBackups.rule.invalid", { max }) : t(`networkBackups.rule.${id}Hint`)}
        </p>
      </div>
    );
  };

  return (
    <Card className="max-w-2xl">
      <CardContent className="p-6">
        <form className="space-y-4" onSubmit={save}>
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">{t("networkBackups.rule.title")}</h2>
            <p className="text-xs text-muted-foreground">{t("networkBackups.rule.text")}</p>
          </div>
          <div className="flex flex-wrap gap-4">
            {field("keep", keep, setKeep, BACKUP_KEEP_MAX)}
            {field("days", days, setDays, BACKUP_DAYS_MAX)}
          </div>
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <div className="flex justify-end">
            <Button type="submit" disabled={!usable || !changed || busy}>
              {busy ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <Save className="mr-1.5 h-4 w-4" aria-hidden />
              )}
              {t("networkBackups.rule.save")}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
