"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";

/** The limits as /api/admin/routing/limits gives them. */
interface RouteLimitsView {
  quota: number;
  holdHours: number;
  quotaMax: number;
  holdHoursMax: number;
}

/** A field's text as a whole number from 0 to `max`, or null. */
function wholeNumber(text: string, max: number): number | null {
  const typed = text.trim();
  if (!/^\d+$/.test(typed)) return null;
  const value = Number(typed);
  return Number.isSafeInteger(value) && value <= max ? value : null;
}

/**
 * Admin → System, for `admin.system`: how many route names one project may
 * have on one host, and how many hours a name a project gave up stays held
 * for it (issue #94). Read and saved through /api/admin/routing/limits.
 */
export function RouteLimitsCard() {
  const { t } = useLocale();
  const [view, setView] = useState<RouteLimitsView | null>(null);
  const [quota, setQuota] = useState("");
  const [hold, setHold] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    void (async () => {
      try {
        const res = await fetch("/api/admin/routing/limits", { cache: "no-store" });
        if (!res.ok || gone) return;
        const body = (await res.json()) as RouteLimitsView;
        if (gone) return;
        setView(body);
        setQuota(String(body.quota));
        setHold(String(body.holdHours));
      } catch {
        // The card stays empty.
      }
    })();
    return () => {
      gone = true;
    };
  }, []);

  if (!view) return null;

  const quotaValue = wholeNumber(quota, view.quotaMax);
  const holdValue = wholeNumber(hold, view.holdHoursMax);
  const valid = quotaValue !== null && holdValue !== null;
  const changed = valid && (quotaValue !== view.quota || holdValue !== view.holdHours);

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/routing/limits", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quota: quotaValue, holdHours: holdValue }),
      });
      const body = (await res.json().catch(() => ({}))) as Partial<RouteLimitsView> & { error?: string; code?: string };
      if (!res.ok) {
        setError(body.code === "ROUTE_LIMIT_INVALID" ? t("admin.routing.limits.invalid") : (body.error ?? t("admin.routing.limits.saveFailed")));
        return;
      }
      const saved = body as RouteLimitsView;
      setView(saved);
      setQuota(String(saved.quota));
      setHold(String(saved.holdHours));
      toast.success(t("admin.routing.limits.saved"));
    } catch {
      setError(t("admin.routing.limits.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card data-testid="route-limits-card">
      <CardHeader>
        <CardTitle className="text-base">{t("admin.routing.limits.title")}</CardTitle>
        <p className="text-xs text-muted-foreground">{t("admin.routing.limits.desc")}</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="route-quota">{t("admin.routing.limits.quotaLabel")}</Label>
            <Input
              id="route-quota"
              type="number"
              inputMode="numeric"
              min={0}
              max={view.quotaMax}
              step={1}
              value={quota}
              onChange={(e) => setQuota(e.target.value)}
              aria-invalid={quotaValue === null}
            />
            <p className="text-xs text-muted-foreground">{t("admin.routing.limits.quotaHint", { max: String(view.quotaMax) })}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="route-hold">{t("admin.routing.limits.holdLabel")}</Label>
            <Input
              id="route-hold"
              type="number"
              inputMode="numeric"
              min={0}
              max={view.holdHoursMax}
              step={1}
              value={hold}
              onChange={(e) => setHold(e.target.value)}
              aria-invalid={holdValue === null}
            />
            <p className="text-xs text-muted-foreground">{t("admin.routing.limits.holdHint", { max: String(view.holdHoursMax) })}</p>
          </div>
        </div>
        {!valid && <p className="text-xs text-destructive">{t("admin.routing.limits.invalid")}</p>}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <Button type="button" variant="outline" disabled={busy || !changed} onClick={() => void save()}>
          {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          {t("admin.routing.limits.save")}
        </Button>
      </CardContent>
    </Card>
  );
}
