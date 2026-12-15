"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  Play,
  Square,
  RotateCcw,
  Loader2,
  Trash2,
  Hammer,
  Cpu,
  MemoryStick,
  TriangleAlert,
  ShieldAlert,
  ChevronDown,
  CalendarClock,
  CalendarX,
} from "lucide-react";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ChoiceDialog, type Choice } from "@/components/ui/choice-dialog";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from "@/components/ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PlanRestartDialog, PlannedRestartNotice } from "@/components/servers/PlannedRestart";
import { AnimatedCounter } from "@/components/ui/animated-counter";
import { PoppingMob, withMob } from "@/components/ui/mob-sprites";
import { cn } from "@/lib/utils";
import MetricsCharts, { useMetricsStream, type MetricsPoint } from "@/components/servers/MetricsCharts";
import type { LiveServerStatus } from "@/lib/hooks/use-server-status";
import { useLocale } from "@/context/locale-context";
import {
  PORT_IN_USE_STATUS,
  PORT_RESERVED,
  RCON_PORT_NONE_FREE,
  RCON_PORT_NONE_FREE_STATUS,
} from "@/host/rules/ports";
import { AUTOPAUSE_HARDENED, AUTOPAUSE_HARDENED_TEXT } from "@/host/rules/hardening";
import { PROXY_KIND_UNKNOWN, PROXY_KIND_UNKNOWN_TEXT } from "@/host/rules/routing";

const STATUS_STYLES: Record<string, string> = {
  running:
    "bg-brand-muted text-brand",
  stopped:
    "bg-muted text-muted-foreground",
  starting:
    "bg-warning-muted text-warning",
  stopping:
    "bg-warning-muted text-warning",
  error:
    "bg-destructive-muted text-destructive",
};

// Hero status dot: core colour + whether the surrounding ring pulses ("alive").
const STATUS_DOT: Record<string, { core: string; pulse: boolean; glow: boolean }> = {
  running: { core: "bg-brand", pulse: true, glow: true },
  starting: { core: "bg-warning", pulse: true, glow: false },
  stopping: { core: "bg-warning", pulse: true, glow: false },
  stopped: { core: "bg-muted-foreground/60", pulse: false, glow: false },
  error: { core: "bg-destructive", pulse: false, glow: false },
};

/**
 * Hero status indicator: a core dot inside an (optionally) pulsing ring with a
 * soft glow when the server is alive. Pure CSS animations — reduced-motion safe.
 */
function StatusHero({ status, label }: { status: string; label: string }) {
  const dot = STATUS_DOT[status] ?? STATUS_DOT.stopped;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2.5 rounded-full px-3 py-1 text-sm font-medium",
        STATUS_STYLES[status] ?? STATUS_STYLES.stopped,
      )}
    >
      <span className="relative flex h-3 w-3 items-center justify-center">
        {dot.pulse && (
          <span
            className={cn(
              "absolute inline-flex h-full w-full animate-pulse-ring rounded-full opacity-75",
              dot.core,
            )}
          />
        )}
        <span
          className={cn(
            "relative inline-flex h-2.5 w-2.5 rounded-full",
            dot.core,
            dot.glow && "shadow-glow-brand",
          )}
        />
      </span>
      {label}
    </span>
  );
}

/** 2-up live CPU% / RAM% summary, animated counters from the metrics stream. */
function LiveSummary({ points }: { points: MetricsPoint[] }) {
  const latest = points[points.length - 1];
  const cpu = latest?.cpu;
  const ram = latest?.ramPct;
  return (
    <div className="grid grid-cols-2 gap-3">
      {[
        { icon: Cpu, label: "CPU", value: cpu, tint: "text-brand" },
        { icon: MemoryStick, label: "RAM", value: ram, tint: "text-info" },
      ].map(({ icon: Icon, label, value, tint }) => (
        <Card key={label} className="overflow-hidden">
          <CardContent className="flex items-center gap-3 py-3">
            <span className={cn("flex h-9 w-9 items-center justify-center rounded-lg bg-secondary", tint)}>
              <Icon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">{label}</p>
              <p className="text-xl font-semibold tabular-nums">
                {value === undefined ? (
                  // No sample yet: a dash, not a 0 % that looks like a reading.
                  <span className="text-muted-foreground">—</span>
                ) : (
                  <AnimatedCounter value={value} decimals={1} suffix="%" />
                )}
              </p>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}


export interface ServerPlain {
  _id: string;
  name: string;
  identifier: string;
  status: string;
  runtime: string;
  version?: string;
  modLoader?: string;
  port: number;
  rconPort?: number;
  memory: number;
  image: string;
  tag: string;
  containerId?: string;
  containerStatus?: string;
  javaArgs?: string;
  access: { userId: string; permissions: string[] }[];
  createdAt: string;
  /** The node the server is on; none for this machine. */
  node?: { name: string } | null;
}

/**
 * What the panel can be asked to do with a server: the API path, the status
 * shown while it happens, what the toast says once it is accepted, and
 * whether the container is blown away (the toast then shows it).
 */
const ACTIONS = {
  start: { transitional: "starting", toast: "servers.overview.startToast", removesContainer: false },
  /** Stops the server, keeps its container */
  "soft-stop": { transitional: "stopping", toast: "servers.overview.stopToast", removesContainer: false },
  /** Stops the server, removes its container */
  stop: { transitional: "stopping", toast: "servers.overview.removeToast", removesContainer: true },
  /** Stops the server, starts the same container again */
  restart: { transitional: "stopping", toast: "servers.overview.restartToast", removesContainer: false },
  /** Removes the container and builds it again */
  recreate: { transitional: "stopping", toast: "servers.overview.rebuildToast", removesContainer: true },
} as const;

type ActionPath = keyof typeof ACTIONS;
type VersionAction = "update" | "keep";

interface OverviewTabProps {
  server: ServerPlain;
  projectKey: string;
  /** The server's status, kept current by the page (see useServerStatus). */
  live: LiveServerStatus;
  /** The reader may use the server's console (permission server.console). */
  canUseConsole?: boolean;
}

export function OverviewTab({ server, live, canUseConsole = false }: OverviewTabProps) {
  const { t } = useLocale();

  const liveStatus = live.status;
  // Which API path is currently being POSTed (just for the button spinner phase).
  const [pendingAction, setPendingAction] = useState<ActionPath | null>(null);
  // The "which kind of stop / restart?" question that is open, if any.
  const [asking, setAsking] = useState<"stop" | "restart" | null>(null);
  // The "a newer Minecraft version is out" question, and the action that
  // raised it: a start or a hard restart of a server that tracks "latest".
  const [updatePrompt, setUpdatePrompt] = useState<{
    action: ActionPath;
    current: string | null;
    latest: string;
  } | null>(null);
  // Planning a restart for later: the dialog, and a cancellation on its way.
  const [planning, setPlanning] = useState(false);
  const [cancellingPlan, setCancellingPlan] = useState(false);

  const isTransitional = liveStatus === "starting" || liveStatus === "stopping";
  // Its host hardens and its env turns autopause on, or another server
  // reserves a port of it: the panel refuses every start and restart (409), so
  // none is offered until that is put right.
  const portsTaken = live.portsTaken?.length ? live.portsTaken.join(", ") : null;
  const refusal = live.autopauseRefused
    ? { text: t("servers.overview.autopauseHardened"), heldBack: t("servers.overview.autopauseHeldBack") }
    : portsTaken
      ? { text: t("servers.overview.portsTaken", { ports: portsTaken }), heldBack: t("servers.overview.portsTakenHeldBack") }
      : null;
  const startRefused = refusal !== null;

  /**
   * Asks the panel to do something with the server. `versionAction` answers
   * the question the panel may come back with: update to the newer Minecraft
   * version, or keep the one the server runs.
   */
  async function request(action: ActionPath, versionAction?: VersionAction) {
    // A start the panel refuses is not shown as one (a dialog may have been open when the refusal came).
    if (refusal && action !== "soft-stop" && action !== "stop") {
      toast.error(refusal.text);
      return;
    }
    // Show the new state at once; the page's status poller confirms it once
    // the panel has answered this request (never before).
    const answered = live.begin(ACTIONS[action].transitional);
    setPendingAction(action);

    try {
      const res = await fetch(`/api/servers/${server._id}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(versionAction ? { versionAction } : {}),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          current?: string | null;
          latest?: string;
        };
        if (res.status === 409 && body.code === "VERSION_UPDATE_AVAILABLE" && body.latest) {
          // Nothing has been done to the server yet: ask, then send again.
          answered(false);
          setUpdatePrompt({ action, current: body.current ?? null, latest: body.latest });
          return;
        }
        // Refused for autopause on a hardened host: said in the user's language, with the fix.
        if (body.code === AUTOPAUSE_HARDENED) throw new Error(t("servers.overview.autopauseHardened"));
        // Refused for a port another server reserves since: the page's notice says which, once the status says it.
        if (body.code === PORT_RESERVED) throw new Error(t("servers.overview.portReserved"));
        // Its RCON port is another server's, and its host has no free one for it.
        if (body.code === RCON_PORT_NONE_FREE) throw new Error(t("servers.overview.rconPortNoneFree"));
        // Refused while several PROXY switches may be on and the one its software reads cannot be told.
        if (body.code === PROXY_KIND_UNKNOWN) throw new Error(t("servers.overview.proxyKindUnknown"));
        throw new Error(body.error ?? t("servers.overview.actionFailed"));
      }
      toast.success(
        t(ACTIONS[action].toast),
        ACTIONS[action].removesContainer ? withMob(<PoppingMob />) : undefined,
      );
      answered(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.overview.actionFailed"));
      answered(false);
    } finally {
      setPendingAction(null);
    }
  }

  function choose(action: ActionPath) {
    setAsking(null);
    void request(action);
  }

  function answerUpdatePrompt(versionAction: VersionAction) {
    if (!updatePrompt) return;
    const { action } = updatePrompt;
    setUpdatePrompt(null);
    void request(action, versionAction);
  }

  /** Takes back the restart that is planned for later. Nothing happens to the server. */
  async function cancelPlannedRestart() {
    setCancellingPlan(true);
    try {
      const res = await fetch(`/api/servers/${server._id}/scheduled-restart`, { method: "DELETE" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? t("servers.schedule.cancelFailed"));
      }
      toast.success(t("servers.schedule.cancelledToast"));
      live.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.schedule.cancelFailed"));
    } finally {
      setCancellingPlan(false);
    }
  }

  // The harmless way first: it has the focus when the dialog opens.
  const stopChoices: Choice<ActionPath>[] = [
    {
      id: "soft-stop",
      icon: Square,
      title: t("servers.overview.stopNormal"),
      description: t("servers.overview.stopNormalDesc"),
    },
    {
      id: "stop",
      icon: Trash2,
      title: t("servers.overview.stopHard"),
      description: t("servers.overview.stopHardDesc"),
      destructive: true,
    },
  ];
  const restartChoices: Choice<ActionPath>[] = [
    {
      id: "restart",
      icon: RotateCcw,
      title: t("servers.overview.restartNormal"),
      // With changed settings waiting, the container is replaced either way.
      description: live.envOutdated
        ? t("servers.overview.restartNormalEnvDesc")
        : live.hardeningPending
          ? t("servers.overview.restartNormalHardenDesc")
          : live.restartPending
            ? t("servers.overview.restartNormalPendingDesc")
            : t("servers.overview.restartNormalDesc"),
    },
    {
      id: "recreate",
      icon: Hammer,
      title: t("servers.overview.restartHard"),
      description: t("servers.overview.restartHardDesc"),
      destructive: true,
    },
  ];

  const isRunning = liveStatus === "running";
  const isStopped = liveStatus === "stopped" || liveStatus === "error";

  // One metrics connection for the page; the summary and the charts share it.
  const metrics = useMetricsStream(server._id, { enabled: isRunning });

  const crash = live.crash;
  const storedStatus = live.containerStatus ?? server.containerStatus;
  // A container that could not have its port, or a start a hardened host refused
  // for autopause: said in the user's language.
  const containerStatus =
    storedStatus === PORT_IN_USE_STATUS
      ? t("servers.create.portTaken")
      : storedStatus === RCON_PORT_NONE_FREE_STATUS
        ? t("servers.overview.rconPortNoneFree")
        : storedStatus === AUTOPAUSE_HARDENED_TEXT
          ? t("servers.overview.autopauseHardened")
          : storedStatus === PROXY_KIND_UNKNOWN_TEXT
            ? t("servers.overview.proxyKindUnknown")
            : storedStatus;

  const spinnerOrIcon = (
    Icon: React.ComponentType<{ className?: string }>,
    ...actions: ActionPath[]
  ) =>
    pendingAction !== null && actions.includes(pendingAction) ? (
      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
    ) : (
      <Icon className="mr-1.5 h-4 w-4" />
    );

  const info: { label: string; value: string; mono?: boolean }[] = [
    { label: t("servers.overview.fieldRuntime"), value: server.runtime },
    { label: t("servers.overview.fieldVersion"), value: server.version ?? "latest", mono: true },
    { label: t("servers.overview.fieldModLoader"), value: server.modLoader ?? "Vanilla" },
    { label: t("servers.overview.fieldPort"), value: String(server.port), mono: true },
    {
      label: t("servers.overview.fieldRconPort"),
      value: server.rconPort ? String(server.rconPort) : "—",
      mono: true,
    },
    { label: t("servers.overview.fieldRam"), value: `${server.memory} MB` },
    { label: t("servers.overview.fieldIdentifier"), value: server.identifier, mono: true },
    { label: t("servers.overview.fieldImage"), value: `${server.image}:${server.tag}`, mono: true },
  ];

  const busy = pendingAction !== null || isTransitional;
  // The node the server is on cannot be reached: nothing can be done to it now.
  const unreachable = live.hostReachable === false;
  // Reason a control is unavailable — surfaced in a tooltip on the disabled button.
  const startReason = unreachable
    ? t("servers.hosts.noAction")
    : isTransitional
      ? t(`servers.status.${liveStatus}`)
      : !isStopped
        ? t("servers.overview.alreadyRunning")
        : (refusal?.heldBack ?? null);
  const runningReason = unreachable
    ? t("servers.hosts.noAction")
    : isTransitional
      ? t(`servers.status.${liveStatus}`)
      : !isRunning
        ? t("servers.overview.mustBeRunning")
        : null;
  // A restart starts the server again: held back as a start is.
  const restartReason = runningReason ?? refusal?.heldBack ?? null;

  // Wrap a disabled button so the reason is explained on hover/focus.
  const withReason = (node: React.ReactNode, reason: string | null) =>
    reason ? (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">{node}</span>
        </TooltipTrigger>
        <TooltipContent>{reason}</TooltipContent>
      </Tooltip>
    ) : (
      node
    );

  return (
    <div className="space-y-6">
      {/* Status + Actions */}
      <TooltipProvider delayDuration={200}>
        <div className="flex flex-wrap items-center gap-3">
          <StatusHero status={liveStatus} label={t(`servers.status.${liveStatus}`)} />

          <div
            className={cn(
              "flex flex-wrap gap-2 transition-opacity duration-200",
              busy && "pointer-events-none opacity-60",
            )}
          >
            {withReason(
              <Button
                size="sm"
                variant="brand"
                onClick={() => void request("start")}
                disabled={unreachable || isTransitional || !isStopped || startRefused}
              >
                {spinnerOrIcon(Play, "start")}
                {t("servers.overview.start")}
              </Button>,
              startReason,
            )}
            {/* Stop and Restart each ask which kind is meant before anything is sent. */}
            {withReason(
              <Button
                size="sm"
                variant="destructive"
                onClick={() => setAsking("stop")}
                disabled={unreachable || isTransitional || !isRunning}
              >
                {spinnerOrIcon(Square, "soft-stop", "stop")}
                {t("servers.overview.stop")}
              </Button>,
              runningReason,
            )}
            {/* Restart now, or behind the arrow: at a time of one's choosing. */}
            {withReason(
              <span className="inline-flex">
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-r-none"
                  onClick={() => setAsking("restart")}
                  disabled={unreachable || isTransitional || !isRunning || startRefused}
                >
                  {spinnerOrIcon(RotateCcw, "restart", "recreate")}
                  {t("servers.overview.restart")}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="sm"
                      variant="outline"
                      className="-ml-px rounded-l-none px-2"
                      aria-label={t("servers.schedule.more")}
                      disabled={unreachable || isTransitional || !isRunning || startRefused}
                    >
                      <ChevronDown className="h-4 w-4" aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setPlanning(true)}>
                      <CalendarClock aria-hidden />
                      {t("servers.schedule.menuPlan")}
                    </DropdownMenuItem>
                    {live.scheduledRestart && (
                      <DropdownMenuItem
                        onSelect={() => void cancelPlannedRestart()}
                        disabled={cancellingPlan}
                      >
                        <CalendarX aria-hidden />
                        {t("servers.schedule.menuCancel")}
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>,
              restartReason,
            )}
          </div>
        </div>
      </TooltipProvider>

      {/* Why the server is not running, or that it has been crashing */}
      {crash?.halted ? (
        <div
          role="alert"
          className="flex gap-3 rounded-lg border border-destructive/40 bg-destructive-muted p-3 text-sm"
        >
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <div className="min-w-0">
            <p className="font-medium text-destructive">{t("servers.overview.crashHaltedTitle")}</p>
            <p className="text-muted-foreground">
              {t("servers.overview.crashHaltedDesc", {
                count: crash.count,
                code: crash.lastExitCode,
              })}
            </p>
          </div>
        </div>
      ) : crash && isRunning ? (
        <div
          role="status"
          className="flex gap-3 rounded-lg border border-warning/40 bg-warning-muted p-3 text-sm"
        >
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0">
            <p className="font-medium text-warning">{t("servers.overview.crashRestartedTitle")}</p>
            <p className="text-muted-foreground">
              {t("servers.overview.crashRestartedDesc", {
                count: crash.count,
                code: crash.lastExitCode,
                limit: crash.limit,
              })}
            </p>
          </div>
        </div>
      ) : liveStatus === "error" && containerStatus ? (
        <div
          role="alert"
          className="flex gap-3 rounded-lg border border-destructive/40 bg-destructive-muted p-3 text-sm"
        >
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <div className="min-w-0">
            <p className="font-medium text-destructive">{t("servers.overview.errorTitle")}</p>
            <p className="break-words font-mono text-xs text-muted-foreground">{containerStatus}</p>
          </div>
        </div>
      ) : null}

      {/* The server restarts by itself later */}
      {live.scheduledRestart && (
        <PlannedRestartNotice
          plan={live.scheduledRestart}
          onCancel={() => void cancelPlannedRestart()}
          cancelling={cancellingPlan}
        />
      )}

      {/* Its host hardens and its env turns autopause on: it does not start until the key is removed
          (one that runs, in a container made before, does not start again) */}
      {live.autopauseRefused && (
        <div
          role="alert"
          className="flex gap-3 rounded-lg border border-destructive/40 bg-destructive-muted p-3 text-sm"
        >
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1 text-destructive">
            {liveStatus === "running" || liveStatus === "starting"
              ? t("servers.overview.autopauseHardenedRunning")
              : t("servers.overview.autopauseHardened")}
          </p>
        </div>
      )}

      {/* Another server reserves a port of it (given away while this one was elsewhere): it does not start until one of the two has another port */}
      {portsTaken && (
        <div
          role="alert"
          className="flex gap-3 rounded-lg border border-destructive/40 bg-destructive-muted p-3 text-sm"
        >
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1 text-destructive">
            {liveStatus === "running" || liveStatus === "starting"
              ? t("servers.overview.portsTakenRunning", { ports: portsTaken })
              : t("servers.overview.portsTaken", { ports: portsTaken })}
          </p>
        </div>
      )}

      {/* A container made with env keys the panel no longer allows: they run as root in it until it is made anew */}
      {live.envOutdated && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-muted p-3 text-sm"
        >
          <TriangleAlert className="h-4 w-4 shrink-0 text-warning" />
          <p className="min-w-0 flex-1 text-warning">{t("servers.overview.envOutdated")}</p>
          {/* None that would be refused: autopause on a host that hardens. */}
          {isRunning && !startRefused && (
            <Button size="sm" variant="outline" onClick={() => setAsking("restart")} disabled={busy}>
              {t("servers.overview.restartNow")}
            </Button>
          )}
        </div>
      )}

      {/* A container made before its host hardened: the panel's next start or restart makes it anew, hardened */}
      {live.hardeningPending && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-muted p-3 text-sm"
        >
          <ShieldAlert className="h-4 w-4 shrink-0 text-warning" />
          <p className="min-w-0 flex-1 text-warning">{t("servers.overview.hardeningPending")}</p>
          {/* One restart offered (the banner above has it); none that would be refused. */}
          {isRunning && !live.envOutdated && !startRefused && (
            <Button size="sm" variant="outline" onClick={() => setAsking("restart")} disabled={busy}>
              {t("servers.overview.restartNow")}
            </Button>
          )}
        </div>
      )}

      {/* Saved settings the running server does not use yet */}
      {live.restartPending && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-muted p-3 text-sm"
        >
          <RotateCcw className="h-4 w-4 shrink-0 text-warning" />
          <p className="min-w-0 flex-1 text-warning">{t("servers.overview.restartPending")}</p>
          {/* The same restart is offered once: by the banner above, when it shows one; none that would be refused. */}
          {!startRefused && !((live.envOutdated || live.hardeningPending) && isRunning) && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setAsking("restart")}
              disabled={busy}
            >
              {t("servers.overview.restartNow")}
            </Button>
          )}
        </div>
      )}

      {/* Live Metrics */}
      {isRunning && (
        <>
          <LiveSummary points={metrics.points} />
          <MetricsCharts points={metrics.points} connected={metrics.connected} />
        </>
      )}

      {/* Info Grid */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {info.map((item) => (
          <Card key={item.label}>
            <CardHeader className="pb-1 pt-3">
              <CardTitle className="text-xs font-medium text-muted-foreground">
                {item.label}
              </CardTitle>
            </CardHeader>
            <CardContent className="pb-3">
              <p
                className={cn(
                  "break-all text-sm font-semibold",
                  item.mono && "font-mono",
                )}
              >
                {item.value}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Container Info */}
      {server.containerId && (
        <Card>
          <CardHeader className="pb-1 pt-3">
            <CardTitle className="text-sm font-medium">{t("servers.overview.container")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 pb-3">
            <div className="flex items-center gap-2 text-xs">
              <span className="w-28 shrink-0 text-muted-foreground">{t("servers.overview.containerId")}</span>
              <span className="break-all font-mono text-foreground">
                {server.containerId.slice(0, 12)}
              </span>
            </div>
            {containerStatus && (
              <div className="flex items-center gap-2 text-xs">
                <span className="w-28 shrink-0 text-muted-foreground">
                  {t("servers.overview.containerStatus")}
                </span>
                <span className="font-mono text-foreground">
                  {containerStatus}
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Stop: keep the container, or remove it? */}
      <ChoiceDialog
        open={asking === "stop"}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("servers.overview.stopDialogTitle")}
        description={t("servers.overview.stopDialogDesc", { name: server.name })}
        choices={stopChoices}
        cancelLabel={t("servers.overview.dialogCancel")}
        onChoose={choose}
      />

      {/* Restart: the same container, or a new one? */}
      <ChoiceDialog
        open={asking === "restart"}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("servers.overview.restartDialogTitle")}
        description={t("servers.overview.restartDialogDesc", { name: server.name })}
        choices={restartChoices}
        cancelLabel={t("servers.overview.dialogCancel")}
        onChoose={choose}
      />

      {/* Restart later: when, which kind, and what the players are told */}
      <PlanRestartDialog
        serverId={server._id}
        open={planning}
        onOpenChange={setPlanning}
        restartPending={live.restartPending}
        canWriteMessage={canUseConsole}
        onPlanned={() => {
          setPlanning(false);
          live.refresh();
        }}
      />

      {/* A newer Minecraft version is out: the panel answered a start or a
          hard restart with 409 VERSION_UPDATE_AVAILABLE. */}
      <Dialog open={updatePrompt !== null} onOpenChange={(o) => !o && setUpdatePrompt(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("servers.overview.updateTitle")}</DialogTitle>
            <DialogDescription>
              {t("servers.overview.updateDesc", {
                latest: updatePrompt?.latest ?? "",
                current: updatePrompt?.current ?? "—",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" onClick={() => setUpdatePrompt(null)}>
              {t("servers.overview.updateCancel")}
            </Button>
            <Button variant="secondary" onClick={() => answerUpdatePrompt("keep")}>
              {t("servers.overview.updateKeep")}
            </Button>
            <Button variant="brand" onClick={() => answerUpdatePrompt("update")}>
              {t("servers.overview.updateConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
