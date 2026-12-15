"use client";

import Link from "next/link";
import { useEffect, useState, type ComponentProps } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Server,
  HardDrive,
  RefreshCw,
  Circle,
  Truck,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AnimatedCounter } from "@/components/ui/animated-counter";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { useLocale } from "@/context/locale-context";
import SystemMetricsCharts from "@/components/admin/SystemMetricsCharts";
import { HostFigures, type HostCapacityView } from "@/components/hosts/host-figures";
import { StatusBadge } from "@/components/ui/status-badge";
import { HardeningBadge } from "@/components/admin/hardening-badge";
import { RoutingFields } from "@/components/admin/routing-fields";
import { RouterState } from "@/components/admin/router-state";
import { RouteLimitsCard } from "@/components/admin/route-limits-card";
import { useRouterView } from "@/components/admin/use-router-view";
import type { MaintenanceNotice } from "@/lib/panel-move/types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: { privatePort: number; publicPort?: number; type: string }[];
  created: number;
  // per-container metrics enriched by the API route
  cpuPct?: number;
  memPct?: number;
  memUsedMb?: number;
}

interface OrchestratorHealth {
  daemon: "connected" | "disconnected" | "reconnecting";
  circuit: "closed" | "open" | "half-open";
  activeStreams: number;
  pendingOperations: number;
}

interface SystemData {
  docker: OrchestratorHealth | null;
  memory: { total: number; free: number; used: number };
  containers: ContainerInfo[];
  containerCount: { total: number; running: number };
  /** Whether this machine hardens its servers' containers (AETHERA_SERVER_HARDENING). */
  serverHardening?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function DaemonBadge({
  status,
}: {
  status: "connected" | "disconnected" | "reconnecting";
}) {
  const { t } = useLocale();
  const colors = {
    connected: "bg-brand",
    disconnected: "bg-destructive",
    reconnecting: "bg-warning",
  };
  const labels = {
    connected: t("admin.dashboard.daemonConnected"),
    disconnected: t("admin.dashboard.daemonDisconnected"),
    reconnecting: t("admin.dashboard.daemonReconnecting"),
  };
  return (
    <span className="inline-flex items-center gap-1.5 text-sm">
      <span className={cn("h-2 w-2 rounded-full", colors[status])} />
      {labels[status]}
    </span>
  );
}

function CircuitBadge({
  state,
}: {
  state: "closed" | "open" | "half-open";
}) {
  const { t } = useLocale();
  const colors = {
    closed: "text-brand",
    open: "text-destructive",
    "half-open": "text-warning",
  };
  const labels = {
    closed: t("admin.dashboard.circuitClosed"),
    open: t("admin.dashboard.circuitOpen"),
    "half-open": t("admin.dashboard.circuitHalfOpen"),
  };
  return (
    <span className={cn("text-sm font-medium", colors[state])}>
      {labels[state]}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Stat Card
// ---------------------------------------------------------------------------

function StatCard({
  title,
  value,
  subtitle,
  icon: Icon,
  accent,
}: {
  title: string;
  value: React.ReactNode;
  subtitle?: string;
  icon: React.ComponentType<{ className?: string }>;
  accent?: boolean;
}) {
  return (
    <Card interactive className="group animate-slide-up">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">
          {title}
        </CardTitle>
        <Icon
          className={cn(
            "h-4 w-4 text-muted-foreground transition-colors group-hover:text-muted-foreground",
            accent && "text-brand group-hover:text-brand",
          )}
        />
      </CardHeader>
      <CardContent>
        <p className="text-2xl font-bold tabular-nums">{value}</p>
        {subtitle && (
          <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Metric Badge
// ---------------------------------------------------------------------------

function MetricBadge({ value }: { value?: number }) {
  if (value === undefined) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  const cls =
    value > 80
      ? "bg-destructive-muted text-destructive"
      : value >= 50
        ? "bg-warning-muted text-warning"
        : "bg-brand-muted text-brand";
  return (
    <span className={cn("inline-flex rounded px-1.5 py-0.5 text-xs font-medium tabular-nums", cls)}>
      {value.toFixed(1)}%
    </span>
  );
}

// ---------------------------------------------------------------------------
// Container Table
// ---------------------------------------------------------------------------

function ContainerTable({ containers }: { containers: ContainerInfo[] }) {
  const { t } = useLocale();
  if (containers.length === 0) {
    return (
      <EmptyState
        icon={<Server className="h-6 w-6" />}
        title={t("admin.dashboard.noContainers")}
        className="border-0 py-8"
      />
    );
  }

  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border bg-muted">
            <th className="px-3 py-2 text-left font-medium text-muted-foreground">{t("admin.dashboard.colName")}</th>
            <th className="px-3 py-2 text-left font-medium text-muted-foreground">{t("admin.dashboard.colImage")}</th>
            <th className="px-3 py-2 text-left font-medium text-muted-foreground">{t("admin.dashboard.colStatus")}</th>
            <th className="px-3 py-2 text-left font-medium text-muted-foreground">{t("admin.dashboard.colCpu")}</th>
            <th className="px-3 py-2 text-left font-medium text-muted-foreground">{t("admin.dashboard.colRam")}</th>
            <th className="px-3 py-2 text-left font-medium text-muted-foreground">{t("admin.dashboard.colPorts")}</th>
          </tr>
        </thead>
        <tbody>
          {containers.map((c) => (
            <tr
              key={c.id}
              className="border-b border-border transition-colors last:border-0 hover:bg-muted"
            >
              <td className="px-3 py-2 font-mono text-xs">{c.name}</td>
              <td className="px-3 py-2 text-muted-foreground">{c.image}</td>
              <td className="px-3 py-2">
                <span className="inline-flex items-center gap-1.5">
                  <Circle
                    className={cn(
                      "h-2 w-2 fill-current",
                      c.state === "running"
                        ? "text-brand"
                        : c.state === "exited"
                          ? "text-muted-foreground"
                          : "text-warning",
                    )}
                  />
                  {c.status}
                </span>
              </td>
              <td className="px-3 py-2">
                <MetricBadge value={c.cpuPct} />
              </td>
              <td className="px-3 py-2">
                <MetricBadge value={c.memPct} />
              </td>
              <td className="px-3 py-2 font-mono text-xs text-muted-foreground">
                {c.ports
                  .filter((p) => p.publicPort)
                  .map((p) => `${p.publicPort}→${p.privatePort}`)
                  .join(", ") || "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Dashboard
// ---------------------------------------------------------------------------

/** A host as the system page shows it: this machine (no name) or a node. */
export interface HostRowView {
  id: string;
  name: string | null;
  online: boolean;
  /** This machine with AETHERA_LOCAL_HOST=off: it runs the panel, and takes no servers. */
  switchedOff?: boolean;
  capacity: HostCapacityView | null;
  serverCount: number;
}

function HostsCard({ hosts }: { hosts: HostRowView[] }) {
  const { t } = useLocale();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("admin.dashboard.hosts")}</CardTitle>
        <p className="text-xs text-muted-foreground">{t("admin.dashboard.hostsDesc")}</p>
      </CardHeader>
      <CardContent className="divide-y divide-border/60">
        {hosts.map((host) => (
          <div key={host.id} data-testid="host-row" className="space-y-1 py-2.5 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{host.name ?? t("servers.hosts.local")}</span>
              {host.switchedOff ? (
                <StatusBadge variant="disabled">{t("admin.nodes.switchedOff")}</StatusBadge>
              ) : (
                <StatusBadge variant={host.online ? "running" : "disabled"}>
                  {host.online ? t("servers.hosts.online") : t("servers.hosts.offline")}
                </StatusBadge>
              )}
            </div>
            <HostFigures capacity={host.capacity} serverCount={host.serverCount} />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/** Routing on the panel's own machine: its players' domain and its router. */
function RoutingCard() {
  const { t } = useLocale();
  const { view, reload } = useRouterView<ComponentProps<typeof RouterState>["view"] & { localHostOff: boolean }>(
    "/api/admin/routing",
  );
  return (
    <Card data-testid="routing-card">
      <CardHeader>
        <CardTitle className="text-base">{t("admin.routing.title")}</CardTitle>
        <p className="text-xs text-muted-foreground">{t("admin.routing.desc")}</p>
      </CardHeader>
      <CardContent className="space-y-3">
        {view?.localHostOff && <p className="text-sm text-muted-foreground">{t("admin.routing.localHostOff")}</p>}
        {view && !view.localHostOff && (
          <>
            <RoutingFields
              hostId="local"
              domain={view.domain}
              address={null}
              onSaved={() => reload()}
            />
            <RouterState hostId="local" hostName={t("servers.hosts.local")} view={view} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** A server as the cards of folder names list it. */
export interface FolderServerView {
  name: string;
  /** `<project>/<identifier>`. */
  label: string;
  /** Its page. */
  href: string;
  /** Its container is up: it uses the folder now. */
  running: boolean;
}

/** A folder name that more than one server of a host has, as Admin → System lists it. */
export interface SharedFolderView {
  /** The node's name; null for this machine. */
  hostName: string | null;
  folder: string;
  servers: FolderServerView[];
}

/** A server without its folder key, as Admin → System lists it. */
export interface KeylessServerView {
  /** The node's name; null for this machine. */
  hostName: string | null;
  folder: string;
  server: FolderServerView;
  /** `<project>/<identifier>` of the server that holds its key, if one does. */
  heldBy: string | null;
}

function FolderServerLink({ server }: { server: FolderServerView }) {
  const { t } = useLocale();
  return (
    <span data-testid="shared-folder-server" className="inline-flex flex-wrap items-baseline gap-x-1.5">
      <Link href={server.href} className="font-mono text-xs text-foreground underline-offset-2 hover:underline">
        {server.label}
      </Link>
      <span className="text-xs text-muted-foreground">{server.name}</span>
      {server.running && <StatusBadge variant="running">{t("admin.dashboard.sharedFoldersRunning")}</StatusBadge>}
    </span>
  );
}

/**
 * Admin → System: servers of one host that share a folder name, from before
 * the panel refused that. They use one folder, so one world. Nothing was
 * renamed: the card says which one to keep and how the others get a folder
 * of their own. Not by a move: a move takes the folder from those that stay.
 */
function SharedFoldersCard({ shared }: { shared: SharedFolderView[] }) {
  const { t } = useLocale();
  return (
    <Card data-testid="shared-folders-card">
      <CardHeader className="space-y-0">
        <div className="flex min-w-0 items-start gap-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0 space-y-1">
            <CardTitle className="text-base">{t("admin.dashboard.sharedFolders")}</CardTitle>
            <p className="text-xs text-muted-foreground">{t("admin.dashboard.sharedFoldersDesc")}</p>
            <ol className="list-decimal space-y-0.5 pl-4 text-xs text-muted-foreground">
              <li>{t("admin.dashboard.sharedFoldersKeep")}</li>
              <li>{t("admin.dashboard.sharedFoldersOthers")}</li>
            </ol>
            <p className="text-xs font-medium text-foreground">{t("admin.dashboard.sharedFoldersNoMove")}</p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="divide-y divide-border/60">
        {shared.map((entry) => (
          <div
            key={`${entry.hostName ?? ""}:${entry.folder}`}
            data-testid="shared-folder-row"
            className="space-y-0.5 py-2 text-sm first:pt-0 last:pb-0"
          >
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono">{entry.folder}</span>
              <span className="text-xs text-muted-foreground">
                {t("admin.dashboard.sharedFoldersOn", { host: entry.hostName ?? t("servers.hosts.local") })}
              </span>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-0.5">
              {entry.servers.map((server) => (
                <FolderServerLink key={server.href} server={server} />
              ))}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/**
 * Admin → System: servers without their folder key, which a move put on
 * their host while another server held the key. The database keeps no other
 * server from such a folder name until the next start of the panel gives
 * each server the key that fits it.
 */
function KeylessServersCard({ servers }: { servers: KeylessServerView[] }) {
  const { t } = useLocale();
  return (
    <Card data-testid="keyless-servers-card">
      <CardHeader className="space-y-0">
        <div className="flex min-w-0 items-start gap-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0 space-y-1">
            <CardTitle className="text-base">{t("admin.dashboard.keylessServers")}</CardTitle>
            <p className="text-xs text-muted-foreground">{t("admin.dashboard.keylessServersDesc")}</p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="divide-y divide-border/60">
        {servers.map((entry) => (
          <div
            key={entry.server.href}
            data-testid="keyless-server-row"
            className="space-y-0.5 py-2 text-sm first:pt-0 last:pb-0"
          >
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono">{entry.folder}</span>
              <span className="text-xs text-muted-foreground">
                {t("admin.dashboard.sharedFoldersOn", { host: entry.hostName ?? t("servers.hosts.local") })}
              </span>
            </div>
            <div className="flex flex-wrap items-baseline gap-x-3">
              <FolderServerLink server={entry.server} />
              {entry.heldBy && (
                <span className="text-xs text-muted-foreground">
                  {t("admin.dashboard.keylessServersHeldBy", { server: entry.heldBy })}
                </span>
              )}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/** Admin → System: the way to the page that moves this panel to another machine. */
function MovePanelCard({ maintenance }: { maintenance: MaintenanceNotice | null }) {
  const { t } = useLocale();
  return (
    <Card data-testid="move-panel-card">
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="flex min-w-0 items-start gap-3">
          <Truck className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 space-y-1">
            <CardTitle className="text-base">{t("admin.dashboard.movePanel")}</CardTitle>
            <p className="text-xs text-muted-foreground">{t("admin.dashboard.movePanelDesc")}</p>
          </div>
        </div>
        <Button asChild variant="outline" size="sm" className="shrink-0">
          <Link href="/admin/panel-move">
            {t("admin.dashboard.movePanelOpen")}
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </Button>
      </CardHeader>
      {maintenance && (
        <CardContent>
          <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-foreground">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            {t(`admin.dashboard.movePanelMaintenance.${maintenance.reason}`)}
          </p>
        </CardContent>
      )}
    </Card>
  );
}

/**
 * Admin → System. Someone who may not see the system (`admin.system` or
 * `admin.users`) but may manage nodes gets the routing card alone: the page
 * sends no system data for them, and nothing of the system is asked.
 */
export function AdminDashboardClient({
  data,
  canViewSystem = true,
  canManageNodes = false,
  ...system
}: {
  /** Null for someone who may not see the system. */
  data: SystemData | null;
  /** `admin.system` or `admin.users`: the system's cards. Without it only the routing card is shown. */
  canViewSystem?: boolean;
  /** `nodes.manage`: may set the players' domain of this machine and restart its router. */
  canManageNodes?: boolean;
  hosts?: HostRowView[];
  canMovePanel?: boolean;
  maintenance?: MaintenanceNotice | null;
  sharedFolders?: SharedFolderView[];
  keylessServers?: KeylessServerView[];
}) {
  if (!canViewSystem || !data) {
    return <div className="space-y-6">{canManageNodes && <RoutingCard />}</div>;
  }
  return <SystemDashboard data={data} canManageNodes={canManageNodes} {...system} />;
}

function SystemDashboard({
  data,
  hosts = [],
  canMovePanel = false,
  canManageNodes = false,
  maintenance = null,
  sharedFolders = [],
  keylessServers = [],
}: {
  data: SystemData;
  hosts?: HostRowView[];
  /** `admin.system`: may move the panel to another machine, and set the routing limits per project. */
  canMovePanel?: boolean;
  /** `nodes.manage`: may set the players' domain of this machine and restart its router. */
  canManageNodes?: boolean;
  /** The maintenance in force, if any (a move prepared, or a restore to check). */
  maintenance?: MaintenanceNotice | null;
  /** Folder names more than one server of a host has (for `admin.system`). */
  sharedFolders?: SharedFolderView[];
  /** Servers without their folder key (for `admin.system`). */
  keylessServers?: KeylessServerView[];
}) {
  const [systemData, setSystemData] = useState<SystemData>(data);
  const [refreshing, setRefreshing] = useState(false);
  const { t } = useLocale();

  async function refresh() {
    setRefreshing(true);
    try {
      const res = await fetch("/api/admin/system");
      if (res.ok) {
        const json = await res.json();
        setSystemData({
          docker: json.docker,
          memory: json.memory,
          containers: json.containers,
          containerCount: {
            total: json.containers.length,
            running: json.containers.filter(
              (c: ContainerInfo) => c.state === "running",
            ).length,
          },
        });
      }
    } catch {
      // silent refresh failure
    } finally {
      setRefreshing(false);
    }
  }

  // Auto-refresh every 10s (drives container metrics polling)
  useEffect(() => {
    const interval = setInterval(refresh, 10_000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="space-y-6">
      {/* Quick stats */}
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard
          title={t("admin.dashboard.container")}
          value={
            <span className="inline-flex items-baseline gap-1">
              <AnimatedCounter value={systemData.containerCount.running} />
              <span className="text-muted-foreground">/</span>
              <AnimatedCounter value={systemData.containerCount.total} />
            </span>
          }
          subtitle={t("admin.dashboard.runningTotal")}
          icon={Server}
          accent={systemData.containerCount.running > 0}
        />
        <StatCard
          title={t("admin.dashboard.dockerDaemon")}
          value={systemData.docker?.daemon ?? t("common.unknown")}
          subtitle={
            systemData.docker
              ? `${t("admin.dashboard.circuitLabel")}: ${systemData.docker.circuit}`
              : undefined
          }
          icon={Activity}
          accent={systemData.docker?.daemon === "connected"}
        />
        <StatCard
          title={t("admin.dashboard.activeStreams")}
          value={<AnimatedCounter value={systemData.docker?.activeStreams ?? 0} />}
          subtitle={`${systemData.docker?.pendingOperations ?? 0} ${t("admin.dashboard.pendingOps")}`}
          icon={HardDrive}
        />
      </div>

      {/* Live system metrics charts */}
      <SystemMetricsCharts />

      {/* Server hardening of this machine's servers' containers (nodes: Admin → Nodes) */}
      {systemData.serverHardening !== undefined && (
        <Card>
          <CardContent data-testid="hardening-line" className="flex items-center justify-between gap-3 p-4">
            <span className="text-sm text-muted-foreground">{t("admin.dashboard.serverHardening")}</span>
            <HardeningBadge hardens={systemData.serverHardening} />
          </CardContent>
        </Card>
      )}

      {/* Docker Health */}
      {systemData.docker && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("admin.dashboard.dockerStatus")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">{t("admin.dashboard.daemon")}</span>
              <DaemonBadge status={systemData.docker.daemon} />
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">{t("admin.dashboard.circuitBreaker")}</span>
              <CircuitBadge state={systemData.docker.circuit} />
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">{t("admin.dashboard.activeStreams")}</span>
              <span className="text-sm font-medium">
                {systemData.docker.activeStreams}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">
                {t("admin.dashboard.pendingOps")}
              </span>
              <span className="text-sm font-medium">
                {systemData.docker.pendingOperations}
              </span>
            </div>
          </CardContent>
        </Card>
      )}

      {/* RAM */}
      {(() => {
        const memUsedPct =
          systemData.memory.total > 0
            ? ((systemData.memory.used / systemData.memory.total) * 100).toFixed(1)
            : "0";
        return (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("admin.dashboard.memory")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{t("admin.dashboard.memUsed")}</span>
                <span className="font-medium">
                  {formatBytes(systemData.memory.used)}
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-secondary">
                <div
                  className={cn(
                    "h-full rounded-full transition-all",
                    Number(memUsedPct) > 90
                      ? "bg-destructive"
                      : Number(memUsedPct) > 70
                        ? "bg-warning"
                        : "bg-brand",
                  )}
                  style={{ width: `${memUsedPct}%` }}
                />
              </div>
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{t("admin.dashboard.memFree")}: {formatBytes(systemData.memory.free)}</span>
                <span>{t("admin.dashboard.memTotal")}: {formatBytes(systemData.memory.total)}</span>
              </div>
            </CardContent>
          </Card>
        );
      })()}

      {hosts.length > 0 && <HostsCard hosts={hosts} />}

      {canManageNodes && <RoutingCard />}

      {/* The limits of routing per project are a panel setting: admin.system. */}
      {canMovePanel && <RouteLimitsCard />}

      {sharedFolders.length > 0 && <SharedFoldersCard shared={sharedFolders} />}

      {keylessServers.length > 0 && <KeylessServersCard servers={keylessServers} />}

      {/* Container list */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">
            {t("admin.dashboard.container")} ({systemData.containers.length})
          </CardTitle>
          <Button
            variant="ghost"
            size="sm"
            onClick={refresh}
            disabled={refreshing}
          >
            <RefreshCw
              className={cn("h-4 w-4", refreshing && "animate-spin")}
            />
          </Button>
        </CardHeader>
        <CardContent>
          <ContainerTable containers={systemData.containers} />
        </CardContent>
      </Card>

      {canMovePanel && <MovePanelCard maintenance={maintenance} />}
    </div>
  );
}
