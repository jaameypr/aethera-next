"use client";

import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { CalendarClock, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, fieldClassName } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useLocale } from "@/context/locale-context";
import { formatPlanTime, formatTimeLeft, type RestartPlanInfo } from "@/lib/servers/restart-plan";

/** The delays on offer, in minutes; "at" is a time of the planner's choosing. */
const DELAYS = [5, 10, 15, 30, 60, 120] as const;
const DEFAULT_DELAY = "10";

/** A date as a `datetime-local` field wants it: local time, to the minute. */
function toLocalInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

interface PlanRestartDialogProps {
  serverId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Saved settings wait for a restart: a normal one applies them. */
  restartPending?: boolean;
  /**
   * The planner may use the server's console, and so may tell the players
   * something in words of their own. The panel refuses a message otherwise.
   */
  canWriteMessage?: boolean;
  /** The panel has taken the plan. */
  onPlanned: () => void;
}

/**
 * Asks when the server is to restart by itself, which kind of restart that
 * is, and what the players are told beforehand.
 */
export function PlanRestartDialog({ open, onOpenChange, ...form }: PlanRestartDialogProps) {
  const { t } = useLocale();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("servers.schedule.dialogTitle")}</DialogTitle>
          <DialogDescription>{t("servers.schedule.dialogDesc")}</DialogDescription>
        </DialogHeader>
        {/* Only there while the dialog is open: every opening starts fresh. */}
        <PlanRestartForm {...form} onCancel={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function PlanRestartForm({
  serverId,
  restartPending,
  canWriteMessage = false,
  onPlanned,
  onCancel,
}: Omit<PlanRestartDialogProps, "open" | "onOpenChange"> & { onCancel: () => void }) {
  const { t, locale } = useLocale();
  const id = useId();

  const [when, setWhen] = useState<string>(DEFAULT_DELAY);
  // A time that works, to start from: in an hour.
  const [atValue, setAtValue] = useState(() => toLocalInput(new Date(Date.now() + 60 * 60_000)));
  const [earliest] = useState(() => toLocalInput(new Date()));
  const [timeError, setTimeError] = useState(false);
  const [hard, setHard] = useState(false);
  const [announce, setAnnounce] = useState(true);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();

    let at: Date;
    if (when === "at") {
      at = new Date(atValue);
      if (!atValue || Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) {
        setTimeError(true);
        return;
      }
    } else {
      at = new Date(Date.now() + Number(when) * 60_000);
    }

    const text = canWriteMessage ? message.trim() : "";
    setBusy(true);
    try {
      const res = await fetch(`/api/servers/${serverId}/scheduled-restart`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(when === "at" ? { at: at.toISOString() } : { inMinutes: Number(when) }),
          hard,
          announce,
          ...(announce && text ? { message: text } : {}),
          // The players are told in the language the planner reads.
          locale,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; at?: string };
      if (!res.ok) throw new Error(body.error ?? t("servers.schedule.failed"));

      const planned = body.at ? new Date(body.at) : at;
      toast.success(t("servers.schedule.plannedToast", { time: formatPlanTime(planned, locale) }));
      onPlanned();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.schedule.failed"));
    } finally {
      setBusy(false);
    }
  }

  const kinds = [
    { hard: false, label: t("servers.overview.restartNormal") },
    { hard: true, label: t("servers.overview.restartHard") },
  ];

  return (
    <form onSubmit={submit} className="grid gap-5" noValidate>
      <div className="grid gap-2">
        <Label htmlFor={`${id}-when`}>{t("servers.schedule.when")}</Label>
        <select
          id={`${id}-when`}
          value={when}
          onChange={(e) => {
            setWhen(e.target.value);
            setTimeError(false);
          }}
          className={cn(fieldClassName, "cursor-pointer")}
        >
          {DELAYS.map((minutes) => (
            <option key={minutes} value={minutes}>
              {minutes < 60
                ? t("servers.schedule.inMinutes", { count: minutes })
                : minutes === 60
                  ? t("servers.schedule.inOneHour")
                  : t("servers.schedule.inHours", { count: minutes / 60 })}
            </option>
          ))}
          <option value="at">{t("servers.schedule.atTime")}</option>
        </select>

        {when === "at" && (
          <div className="grid gap-2 pt-1">
            <Label htmlFor={`${id}-at`}>{t("servers.schedule.time")}</Label>
            <Input
              id={`${id}-at`}
              type="datetime-local"
              value={atValue}
              min={earliest}
              onChange={(e) => {
                setAtValue(e.target.value);
                setTimeError(false);
              }}
              aria-invalid={timeError}
              aria-describedby={timeError ? `${id}-at-error` : undefined}
            />
            {timeError && (
              <p id={`${id}-at-error`} role="alert" className="text-sm text-destructive">
                {t("servers.schedule.timeNeeded")}
              </p>
            )}
          </div>
        )}
      </div>

      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium leading-none">{t("servers.schedule.kind")}</legend>
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-input bg-control p-1">
          {kinds.map((kind) => (
            <label
              key={String(kind.hard)}
              className={cn(
                "cursor-pointer rounded-md px-3 py-1.5 text-center text-sm font-medium transition-colors",
                "has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/25",
                hard === kind.hard
                  ? "bg-secondary text-foreground shadow-z1"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <input
                type="radio"
                name={`${id}-kind`}
                className="sr-only"
                checked={hard === kind.hard}
                onChange={() => setHard(kind.hard)}
              />
              {kind.label}
            </label>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">
          {hard
            ? t("servers.schedule.hardDesc")
            : restartPending
              ? t("servers.overview.restartNormalPendingDesc")
              : t("servers.overview.restartNormalDesc")}
        </p>
      </fieldset>

      <div className="grid gap-2">
        <div className="flex items-center gap-3">
          <Switch id={`${id}-announce`} checked={announce} onCheckedChange={setAnnounce} />
          <Label htmlFor={`${id}-announce`} className="cursor-pointer">
            {t("servers.schedule.announceLabel")}
          </Label>
        </div>
        {announce && (
          <>
            <p className="text-sm text-muted-foreground">{t("servers.schedule.announceHint")}</p>
            {canWriteMessage && (
              <div className="grid gap-2 pt-1">
                <Label htmlFor={`${id}-message`}>{t("servers.schedule.message")}</Label>
                <Input
                  id={`${id}-message`}
                  value={message}
                  maxLength={200}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder={t("servers.schedule.messagePlaceholder")}
                  autoComplete="off"
                />
              </div>
            )}
          </>
        )}
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {t("servers.schedule.cancel")}
        </Button>
        <Button type="submit" variant="brand" disabled={busy}>
          {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
          {busy ? t("servers.schedule.planning") : t("servers.schedule.plan")}
        </Button>
      </DialogFooter>
    </form>
  );
}

interface PlannedRestartNoticeProps {
  plan: RestartPlanInfo;
  onCancel: () => void;
  /** The cancellation is on its way to the panel. */
  cancelling?: boolean;
}

/** Says that the server restarts by itself, when, and lets that be taken back. */
export function PlannedRestartNotice({ plan, onCancel, cancelling }: PlannedRestartNoticeProps) {
  const { t, locale } = useLocale();
  const at = new Date(plan.at);

  // Its own clock, so that the page around it is not drawn again every second.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const secondsLeft = Math.round((at.getTime() - now) / 1000);

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-lg border border-info/40 bg-info-muted p-3 text-sm"
    >
      <CalendarClock className="h-4 w-4 shrink-0 text-info" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          <span>
            {t(plan.hard ? "servers.schedule.bannerHard" : "servers.schedule.banner", {
              time: formatPlanTime(at, locale, new Date(now)),
            })}
          </span>
          {secondsLeft > 0 && (
            // Counts down; not read out anew with every second.
            <span aria-live="off" className="ml-2 font-normal tabular-nums text-muted-foreground">
              {t("servers.schedule.timeLeft", { left: formatTimeLeft(secondsLeft) })}
            </span>
          )}
        </p>
        {plan.announce && (
          <p className="break-words text-muted-foreground">
            {t("servers.schedule.announced")}
            {plan.message ? ` “${plan.message}”` : ""}
          </p>
        )}
      </div>
      <Button size="sm" variant="outline" onClick={onCancel} disabled={cancelling}>
        {t("servers.schedule.cancelPlan")}
      </Button>
    </div>
  );
}
