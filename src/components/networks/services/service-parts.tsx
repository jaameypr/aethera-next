"use client";

import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import type { ServiceView } from "@/lib/networks/service-types";
import type { ServicePhase } from "@/lib/networks/state-types";
import { networkErrorText } from "../error-text";

/** How often a page asks for the services' state (ms). */
export const SERVICE_POLL_MS = 4000;

/** The phases, and what the panel knows beyond them: it told the service to stop, and starts it again. */
type ShownPhase = ServicePhase | "restarting";

const PHASE_STYLE: Record<ShownPhase, { badge: string; pulse: boolean }> = {
  // The colours the diagram has for them.
  starting: { badge: "bg-info-muted text-info", pulse: true },
  running: { badge: "bg-brand-muted text-brand", pulse: true },
  inRound: { badge: "bg-warning-muted text-warning", pulse: true },
  stopping: { badge: "bg-warning-muted text-warning", pulse: true },
  restarting: { badge: "bg-warning-muted text-warning", pulse: true },
  stopped: { badge: "bg-muted text-muted-foreground", pulse: false },
};
const UNKNOWN = { badge: "bg-muted text-muted-foreground", pulse: false };

/** A service's state as a badge. `stale`: the last one that was known, so nothing in it moves. */
export function PhaseBadge({ service, stale = false }: { service: Pick<ServiceView, "phase" | "stopping">; stale?: boolean }) {
  const { t } = useLocale();
  const { stopping } = service;
  const phase: ShownPhase | null = stopping ? (stopping.restart ? "restarting" : "stopping") : service.phase;
  const style = phase === null ? UNKNOWN : PHASE_STYLE[phase];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
        style.badge,
        stale && "grayscale",
      )}
    >
      <span className="relative flex h-1.5 w-1.5 shrink-0">
        {style.pulse && !stale && (
          <span className="absolute inline-flex h-full w-full animate-pulse-ring rounded-full bg-current" />
        )}
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
      </span>
      {t(`networkServices.phase.${phase ?? "unknown"}`)}
    </span>
  );
}

/** Players as "3 / 20"; a dash when nobody counts them (no Bridge module, or it does not run). */
export function playersText(service: Pick<ServiceView, "players" | "maxPlayers">): string {
  if (service.players === null) return "–";
  return service.maxPlayers === null ? String(service.players) : `${service.players} / ${service.maxPlayers}`;
}

/** Why what is shown may be old, or is not there; nothing while it is fresh. */
export function StateNotice({
  stale,
  problem,
  failed,
}: {
  stale: boolean;
  problem: string | null;
  /** The panel itself did not answer the last question. */
  failed: boolean;
}) {
  const { t } = useLocale();
  if (!failed && !stale && problem === null) return null;
  return (
    <p role="status" className="text-sm text-warning">
      {failed ? t("networkServices.panelAway") : networkErrorText({ code: problem }, t, t("networkServices.stale"))}
    </p>
  );
}
