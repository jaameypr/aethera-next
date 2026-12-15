"use client";

import { useState } from "react";
import { Loader2, OctagonX, Play, RotateCcw, Square, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ChoiceDialog, type Choice } from "@/components/ui/choice-dialog";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import type { ServiceChange } from "@/lib/networks/service-changes";
import { serviceHref } from "@/lib/networks/service-names";
import type { ServiceView } from "@/lib/networks/service-types";
import { serviceErrorText } from "./service-errors";

const ICONS: Record<ServiceChange, LucideIcon> = { start: Play, stop: Square, restart: RotateCcw, force: OctagonX };

/**
 * Whether a start may do something. One that is not listed is started only
 * when CloudNet would give the next service its name (startsAnother).
 * CloudNet calls a service it has just made "prepared", which is starting
 * here and may stay so: start is offered until it has come up, and CloudNet
 * ignores one too many.
 */
function canStart(service: ServiceView): boolean {
  if (!service.listed) return service.next === service.name;
  if (service.stopping) return false;
  return service.phase === "stopped" || (service.phase === "starting" && service.startedAt === null);
}

/** The service CloudNet would start in place of this one; null when that is this one, or not known. */
function startsAnother(service: ServiceView): string | null {
  return !service.listed && service.next !== service.name ? service.next : null;
}

const isUp = (service: ServiceView) => service.listed && service.phase !== "stopped" && service.phase !== null;

/** What the buttons of a service do not say by themselves: why it cannot be started now, and, on its page, that a stop takes its time and why there is no restart. */
export function ServiceActionsNote({ service, inList = false }: { service: ServiceView; inList?: boolean }) {
  const { t } = useLocale();
  const other = startsAnother(service);
  const min = service.minServices ?? 0;
  const text = other
    ? t("networkServices.startsAnother", { name: service.name, other, mode: service.task })
    : inList
      ? null
      : service.stopping
        ? t(service.stopping.forced ? "networkServices.stoppingByForce" : "networkServices.stoppingTakesTime")
        : isUp(service) && service.autoDelete !== false
          ? t(`networkServices.noRestart${service.static ? "Static" : ""}${min > 0 ? "Min" : ""}`, { mode: service.task, min })
          : null;
  return text && <p className="text-xs text-muted-foreground">{text}</p>;
}

/**
 * Start, stop and restart of a service (#59). Stop and restart ask first, as
 * on the page of a Docker server, and say what becomes of it: what a static
 * one keeps, and that CloudNet may start another in place of a rotating one.
 * A service stops by its own command and takes its time. While it does, and
 * where there is no command for it, it can be ended by force: by CloudNet,
 * which kills it when it is not done in time.
 * There is no restart of a service that CloudNet deletes when it stops: it
 * would be gone (the service's page says so, ServiceActionsNote).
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
  const [asking, setAsking] = useState<Exclude<ServiceChange, "start"> | null>(null);
  /** It takes no command to stop: the question about force says why it is asked. */
  const [noCommand, setNoCommand] = useState(false);
  const { name } = service;

  async function request(action: ServiceChange) {
    setAsking(null);
    setPending(action);
    try {
      const res = await fetch(`/api${serviceHref(networkKey, name)}/lifecycle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...(service.uniqueId === null ? {} : { run: service.uniqueId }) }),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (body?.code === "SERVICE_NO_STOP_COMMAND") {
        setNoCommand(true);
        setAsking("force");
      } else if (!res.ok) toast.error(serviceErrorText(body, t, t("networkServices.errors.failed")));
      else if (body?.outcome === "unknown") toast.warning(t("networkServices.outcomeUnknown", { name }));
      else if (body?.outcome === "already") toast.info(t("networkServices.alreadyStarted", { name }));
      else if (action === "force" && body?.outcome === "stopping") toast.warning(t("networkServices.stoppingByForce"));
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
  const choices: Record<Exclude<ServiceChange, "start">, Choice<ServiceChange>[]> = {
    stop: [{ id: "stop", icon: Square, title: t("networkServices.stop"), description: stopText, destructive: !service.static }],
    restart: [
      { id: "restart", icon: RotateCcw, title: t("networkServices.restart"), description: t("networkServices.ask.restart") },
    ],
    force: [
      {
        id: "force",
        icon: OctagonX,
        title: t("networkServices.force"),
        description: t("networkServices.ask.force", { node: service.node?.name ?? "" }),
        destructive: true,
      },
    ],
  };

  const up = isUp(service);
  const { stopping } = service;
  const ask = (action: Exclude<ServiceChange, "start">) => {
    setNoCommand(false);
    setAsking(action);
  };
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
        className={cn(compact && "px-2", compact && variant === "destructive" && "text-destructive hover:text-destructive")}
        onClick={() => (action === "start" ? void request("start") : ask(action))}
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
        {stopping ? button("force", !stopping.forced, "destructive") : button("stop", up, "destructive")}
        {(!service.listed || service.autoDelete === false) && button("restart", up && !stopping, "outline")}
      </div>
      <ChoiceDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={asking ? t(`networkServices.ask.${asking}Title`, { name }) : ""}
        description={t(
          asking === "force"
            ? noCommand
              ? "networkServices.ask.forceNoCommand"
              : "networkServices.ask.forceSlow"
            : service.kind === "proxy"
              ? "networkServices.ask.proxyPlayers"
              : "networkServices.ask.players",
        )}
        choices={asking ? choices[asking] : []}
        cancelLabel={t("networkServices.cancel")}
        onChoose={(action) => void request(action)}
      />
    </>
  );
}
