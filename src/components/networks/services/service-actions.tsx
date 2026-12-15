"use client";

import { useState } from "react";
import { Loader2, Play, RotateCcw, Square, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ChoiceDialog, type Choice } from "@/components/ui/choice-dialog";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import type { ServiceChange } from "@/lib/networks/service-changes";
import { serviceHref } from "@/lib/networks/service-names";
import type { ServiceView } from "@/lib/networks/service-types";
import { serviceErrorText } from "./service-errors";

const ICONS: Record<ServiceChange, LucideIcon> = { start: Play, stop: Square, restart: RotateCcw };

/**
 * Whether a start may do something. CloudNet keeps a stopped service as
 * "prepared", which looks like one that is about to start: so start is
 * offered as long as it never came up. CloudNet ignores one too many.
 */
function canStart(service: ServiceView): boolean {
  return !service.listed || service.phase === "stopped" || (service.phase === "starting" && service.startedAt === null);
}

/**
 * Start, stop and restart of a service (#59). Stop and restart ask first, as
 * on the page of a Docker server, and say what becomes of it: what a static
 * one keeps, and that CloudNet may start another in place of a rotating one.
 */
export function ServiceActions({
  networkKey,
  service,
  disabled = false,
  compact = false,
  onChanged,
}: {
  networkKey: string;
  service: ServiceView;
  /** Nothing can be done now: the state is old, or its node is away. */
  disabled?: boolean;
  /** In a row of the list: the icons only, on a phone. */
  compact?: boolean;
  /** The panel answered: the state is worth asking for again. */
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useLocale();
  const [pending, setPending] = useState<ServiceChange | null>(null);
  const [asking, setAsking] = useState<"stop" | "restart" | null>(null);
  const { name } = service;

  async function request(action: ServiceChange) {
    setAsking(null);
    setPending(action);
    try {
      const res = await fetch(`/api${serviceHref(networkKey, name)}/lifecycle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) toast.error(serviceErrorText(body, t, t("networkServices.errors.failed")));
      else if (body?.outcome === "unknown") toast.warning(t("networkServices.outcomeUnknown", { name }));
      else toast.success(t(`networkServices.done.${action}`, { name: typeof body?.name === "string" ? body.name : name }));
    } catch {
      toast.error(t("networkServices.errors.network"));
    } finally {
      await Promise.resolve(onChanged()).catch(() => {});
      setPending(null);
    }
  }

  const min = service.minServices ?? 0;
  const stopText = service.static
    ? t(min > 0 ? "networkServices.ask.stopStaticMin" : "networkServices.ask.stopStatic", { mode: service.task, min })
    : t(min > 0 ? "networkServices.ask.stopRotatingMin" : "networkServices.ask.stopRotating", { mode: service.task, min });
  const choices: Record<"stop" | "restart", Choice<ServiceChange>[]> = {
    stop: [{ id: "stop", icon: Square, title: t("networkServices.stop"), description: stopText, destructive: !service.static }],
    restart: [
      { id: "restart", icon: RotateCcw, title: t("networkServices.restart"), description: t("networkServices.ask.restart") },
    ],
  };

  const up = service.listed && service.phase !== "stopped" && service.phase !== null;
  const button = (action: ServiceChange, enabled: boolean, variant: "brand" | "destructive" | "outline") => {
    const Icon = pending === action ? Loader2 : ICONS[action];
    return (
      <Button
        type="button"
        size="sm"
        variant={compact ? "ghost" : variant}
        aria-label={t(`networkServices.buttons.${action}`, { name })}
        title={compact ? t(`networkServices.${action}`) : undefined}
        disabled={disabled || pending !== null || !enabled}
        className={cn(compact && "px-2", compact && action === "stop" && "text-destructive hover:text-destructive")}
        onClick={() => (action === "start" ? void request("start") : setAsking(action))}
      >
        <Icon className={cn("h-4 w-4", pending === action && "animate-spin")} aria-hidden />
        <span className={cn(compact && "hidden xl:inline")}>{t(`networkServices.${action}`)}</span>
      </Button>
    );
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        {button("start", canStart(service), "brand")}
        {button("stop", up, "destructive")}
        {button("restart", up, "outline")}
      </div>
      <ChoiceDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={asking ? t(`networkServices.ask.${asking}Title`, { name }) : ""}
        description={t(service.kind === "proxy" ? "networkServices.ask.proxyPlayers" : "networkServices.ask.players")}
        choices={asking ? choices[asking] : []}
        cancelLabel={t("networkServices.cancel")}
        onChoose={(action) => void request(action)}
      />
    </>
  );
}
