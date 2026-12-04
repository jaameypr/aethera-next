"use client";

import { useCallback, useState } from "react";
import {
  ComposedChart,
  Area,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ReferenceLine,
  ReferenceArea,
  ResponsiveContainer,
  type TooltipContentProps,
} from "recharts";
import { format } from "date-fns";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useLocale } from "@/context/locale-context";
import { useEventStream } from "@/lib/hooks/use-event-stream";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface MetricsPoint {
  ts: number;
  cpu: number;
  ramPct: number;
  ramUsedMb: number;
}

export interface MetricsStream {
  points: MetricsPoint[];
  connected: boolean;
}

// ── Hook ──────────────────────────────────────────────────────────────────────

const MAX_POINTS = 100;

interface RawFrame {
  ts: string;
  cpu: number;
  ramUsed: number;
  ramPct: number;
}

function toPoint(raw: RawFrame): MetricsPoint | null {
  const ts = Date.parse(raw.ts);
  if (!Number.isFinite(ts)) return null;
  return {
    ts,
    cpu: raw.cpu ?? 0,
    ramPct: raw.ramPct ?? 0,
    ramUsedMb: (raw.ramUsed ?? 0) / 1024 / 1024,
  };
}

/**
 * Live CPU/RAM of a server. Call it once per page and hand the result to
 * whatever shows it: every call is a connection of its own.
 *
 * The stream reconnects by itself. Each connection starts with the samples
 * the panel has collected ("history"), which replace the ones held here, so
 * a reconnect leaves no gap and no duplicates.
 */
export function useMetricsStream(
  serverId: string,
  { enabled = true }: { enabled?: boolean } = {},
): MetricsStream {
  const [points, setPoints] = useState<MetricsPoint[]>([]);

  const onEvent = useCallback((event: string, data: unknown) => {
    if (event === "history") {
      if (!Array.isArray(data)) return;
      const history = (data as RawFrame[])
        .map(toPoint)
        .filter((p): p is MetricsPoint => p !== null);
      setPoints(history.slice(-MAX_POINTS));
      return;
    }

    const point = toPoint(data as RawFrame);
    if (!point) return;
    setPoints((prev) => {
      // Already known (sent in the history as well).
      if (prev.length > 0 && point.ts <= prev[prev.length - 1].ts) return prev;
      const next = [...prev, point];
      return next.length > MAX_POINTS ? next.slice(-MAX_POINTS) : next;
    });
  }, []);

  const { connected } = useEventStream(
    enabled ? `/api/servers/${serverId}/metrics/stream` : null,
    { events: ["history"], onEvent },
  );

  return { points, connected };
}

// ── Shared chart config ───────────────────────────────────────────────────────

const TICK_STYLE = { fill: "var(--muted-foreground)", fontSize: 11 };
const GRID_STROKE = "var(--border)";

// Threshold bands: faint warning 60–80%, faint destructive >80%.
const WARN_FILL = "var(--warning)"; // warning (amber)
const DANGER_FILL = "var(--destructive)"; // destructive (red)

function formatTs(v: number): string {
  try {
    return format(new Date(v), "HH:mm:ss");
  } catch {
    return "";
  }
}

/** Renders the faint 60–80% warning + >80% danger threshold bands. */
function ThresholdBands() {
  return (
    <>
      <ReferenceArea y1={60} y2={80} fill={WARN_FILL} fillOpacity={0.06} ifOverflow="extendDomain" />
      <ReferenceArea y1={80} y2={100} fill={DANGER_FILL} fillOpacity={0.06} ifOverflow="extendDomain" />
    </>
  );
}

/** A glowing dot for the most recent point only (last index). */
function makeGlowDot(color: string, lastIndex: number) {
  function GlowDot(props: { cx?: number; cy?: number; index?: number }) {
    const { cx, cy, index } = props;
    if (cx == null || cy == null || index !== lastIndex) return <g />;
    return (
      <g>
        <circle cx={cx} cy={cy} r={6} fill={color} opacity={0.25} className="animate-pulse-soft" />
        <circle cx={cx} cy={cy} r={3} fill={color} stroke="var(--surface)" strokeWidth={1.5} />
      </g>
    );
  }
  return GlowDot;
}

// ── CpuChart ──────────────────────────────────────────────────────────────────

export function CpuChart({ points }: { points: MetricsPoint[] }) {
  const lastIndex = points.length - 1;
  return (
    <ResponsiveContainer width="100%" height={200}>
      <ComposedChart data={points} margin={{ top: 4, right: 16, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="cpuFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity={0.28} />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke={GRID_STROKE} />
        <ThresholdBands />
        <XAxis
          dataKey="ts"
          tickFormatter={formatTs}
          tick={TICK_STYLE}
          minTickGap={40}
        />
        <YAxis domain={[0, 100]} unit="%" tick={TICK_STYLE} width={42} />
        <Tooltip
          contentStyle={{ background: "var(--glass-bg-thick)", border: "1px solid var(--glass-border)", borderRadius: 10, backdropFilter: "blur(24px)" }}
          labelStyle={{ color: "var(--muted-foreground)", fontSize: 11 }}
          itemStyle={{ color: "var(--brand)" }}
          labelFormatter={(v) => formatTs(v as number)}
          formatter={(v) => [`${(v as number).toFixed(1)}%`, "CPU"]}
        />
        <ReferenceLine y={80} stroke="red" strokeDasharray="4 4" />
        <Area
          type="monotone"
          dataKey="cpu"
          stroke="var(--brand)"
          strokeWidth={1.5}
          fill="url(#cpuFill)"
          dot={makeGlowDot("var(--brand)", lastIndex)}
          activeDot={{ r: 4 }}
          isAnimationActive
          animationDuration={300}
          animationEasing="ease-out"
        />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

// ── RamChart ──────────────────────────────────────────────────────────────────

function RamTooltip({ active, payload, label }: TooltipContentProps) {
  const { t } = useLocale();
  if (!active || !payload?.length) return null;
  const pt = payload[0]?.payload as MetricsPoint | undefined;
  return (
    <div className="glass-thick rounded-md px-2.5 py-1.5 text-xs">
      <p className="mb-1 text-muted-foreground">
        {typeof label === "number" ? formatTs(label) : String(label)}
      </p>
      <p className="text-info">{pt?.ramPct.toFixed(1)}%</p>
      <p className="text-muted-foreground">
        {t("servers.overview.ramUsed", { mb: pt?.ramUsedMb.toFixed(0) ?? "0" })}
      </p>
    </div>
  );
}

export function RamChart({ points }: { points: MetricsPoint[] }) {
  const lastIndex = points.length - 1;
  return (
    <ResponsiveContainer width="100%" height={200}>
      <ComposedChart data={points} margin={{ top: 4, right: 16, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="ramFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--info)" stopOpacity={0.28} />
            <stop offset="100%" stopColor="var(--info)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke={GRID_STROKE} />
        <ThresholdBands />
        <XAxis
          dataKey="ts"
          tickFormatter={formatTs}
          tick={TICK_STYLE}
          minTickGap={40}
        />
        <YAxis domain={[0, 100]} unit="%" tick={TICK_STYLE} width={42} />
        <Tooltip content={RamTooltip} />
        <ReferenceLine y={80} stroke="red" strokeDasharray="4 4" />
        <Area
          type="monotone"
          dataKey="ramPct"
          stroke="var(--info)"
          strokeWidth={1.5}
          fill="url(#ramFill)"
          dot={makeGlowDot("var(--info)", lastIndex)}
          activeDot={{ r: 4 }}
          isAnimationActive
          animationDuration={300}
          animationEasing="ease-out"
        />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

// ── MetricsCharts (default export) ───────────────────────────────────────────

/** Live connection status line: pulsing brand dot streaming / destructive reconnecting. */
function ConnectionHeader({ connected }: { connected: boolean }) {
  const { t } = useLocale();
  const ok = connected;
  return (
    <div className="flex items-center gap-2 text-xs font-medium">
      <span className="relative flex h-2 w-2">
        {ok && (
          <span className="absolute inline-flex h-full w-full animate-pulse-ring rounded-full bg-brand opacity-75" />
        )}
        <span
          className={cn(
            "relative inline-flex h-2 w-2 rounded-full",
            ok ? "bg-brand" : "bg-destructive animate-pulse-soft",
          )}
        />
      </span>
      <span className={ok ? "text-brand" : "text-destructive"}>
        {ok ? t("servers.overview.streaming") : t("servers.overview.reconnecting")}
      </span>
    </div>
  );
}

/** Shimmer placeholder for a single chart cell while we wait for the first frame. */
function ChartSkeleton({ label }: { label: string }) {
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <p className="mb-2 text-xs font-medium text-muted-foreground">{label}</p>
      <Skeleton className="h-[200px] w-full rounded-md" />
    </div>
  );
}

export default function MetricsCharts({ points, connected }: MetricsStream) {
  // Nothing to draw yet → shimmering skeleton instead of an empty chart.
  if (points.length === 0) {
    return (
      <div className="space-y-4 animate-fade-in">
        <ConnectionHeader connected={connected} />
        <div className="grid gap-4 lg:grid-cols-2">
          <ChartSkeleton label="CPU" />
          <ChartSkeleton label="RAM" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <ConnectionHeader connected={connected} />
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-border bg-card p-4 shadow-z1">
          <p className="mb-2 text-xs font-medium text-muted-foreground">CPU</p>
          <CpuChart points={points} />
        </div>
        <div className="rounded-lg border border-border bg-card p-4 shadow-z1">
          <p className="mb-2 text-xs font-medium text-muted-foreground">RAM</p>
          <RamChart points={points} />
        </div>
      </div>
    </div>
  );
}
