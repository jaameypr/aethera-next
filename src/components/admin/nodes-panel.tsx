"use client";

import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowRightLeft,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  DoorOpen,
  Loader2,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  ServerCog,
  Settings2,
  ShieldAlert,
  ShieldOff,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/status-badge";
import { HardeningBadge } from "./hardening-badge";
import { PageHeader } from "@/components/layout/page-header";
import { useLocale } from "@/context/locale-context";
import { cn, copyToClipboard } from "@/lib/utils";
import type { TFunction } from "@/lib/i18n/index";
import type { FirewallState } from "@/host/types";
import { HostFigures } from "@/components/hosts/host-figures";
import { NodeSettingsDialog, type ProjectOption } from "./node-settings-dialog";
import { EmptyHostDialog, type EmptySource } from "./empty-host-dialog";
import { EmptyHostRun } from "./empty-host-run";
import { NodeRemoveDialog } from "./node-remove-dialog";
import { NodePortsDialog } from "./node-ports-dialog";
import { CloudnetResidue } from "./cloudnet-residue";
import { RouterState } from "./router-state";
import { useRouterView } from "./use-router-view";
import { FirewallLine } from "./firewall-state";
import {
  canUpdateFromHere,
  needsUpdate,
  RunnerBadge,
  RunnerBanner,
  RunnerNote,
  RunnerUpdateButton,
  type RunnerSupportView,
} from "./node-runner";

type Space = { total: number; free: number } | null;

export interface NodeCapacityView {
  memory: { total: number; free: number };
  cores: number;
  disk: { data: Space; backup: Space };
}

export interface LocalHostView {
  id: string;
  online: true;
  version: string;
  capacity: NodeCapacityView | null;
  serverCount?: number;
  /** Whether this machine hardens its servers' containers. */
  serverHardening?: boolean;
  /** It takes no servers (AETHERA_LOCAL_HOST=off): a node's runner on it is their host. */
  switchedOff?: boolean;
}

export interface NodeView {
  id: string;
  name: string;
  state: "pending" | "active" | "revoked" | "removed";
  online: boolean;
  runnerVersion: string | null;
  hostname: string | null;
  keyFingerprint: string | null;
  capacity: NodeCapacityView | null;
  capacityAt: string | null;
  lastSeenAt: string | null;
  enrolledAt: string | null;
  createdAt: string;
  address?: string | null;
  seenAddress?: string | null;
  playersDomain?: string | null;
  allowedProjects?: string[] | null;
  serverCount?: number;
  /** Its runner called within the last minute, whether this panel serves it or not. */
  connected?: boolean;
  runnerSupport?: RunnerSupportView | null;
  /** The panel can order its update (else it is done by hand on the node). */
  updatesItself?: boolean;
  update?: { state: "running" | "failed"; at: string; error: string | null } | null;
  /** What the node is for; a node from before roles is a servers node. */
  role?: "servers" | "cloudnet";
  /** A CloudNet node's network. */
  network?: { id: string; name: string; key: string } | null;
  /** The CloudNet version a CloudNet node's runner said. */
  cloudnetVersion?: string | null;
  /** Whether it hardens its servers' containers, as its runner said last; null: its runner did not say. */
  serverHardening?: boolean | null;
}

/** Whether a node runs CloudNet (no servers of the panel, no router, no runner image). */
function isCloudnet(node: { role?: string }): boolean {
  return node.role === "cloudnet";
}

type RouterViewData = ComponentProps<typeof RouterState>["view"];

/** The router of a node as the panel last heard of it; asks again now and then while the tab is in view. */
function NodeRouter({ node }: { node: NodeView }) {
  const { view } = useRouterView<RouterViewData>(node.playersDomain ? `/api/nodes/${node.id}/router` : null, node.online);
  if (!view || !node.playersDomain) return null;
  return <RouterState hostId={node.id} hostName={node.name} view={view} />;
}

/** The node's firewall as its sync applied it last; nothing while the node cannot say (a runner before protocol 4). */
function NodeFirewall({ node }: { node: NodeView }) {
  const { view } = useRouterView<{ state: FirewallState | null }>(
    node.state === "active" ? `/api/nodes/${node.id}/firewall` : null,
    node.online,
  );
  if (!view?.state) return null;
  return <FirewallLine state={view.state} />;
}

export type SetupView = { ready: true } | { ready: false; reason: "missing" | "not-https" | "no-runner-image" };

/** Whether CloudNet nodes can be added: the panel's https address, and a CloudNet runner in this build. */
export type CloudnetSetupView = { ready: true } | { ready: false; reason: "missing" | "not-https" | "no-cloudnet-runner" };

/** A network a new CloudNet node may join (no pending or active node is in it). */
export interface NetworkOption {
  id: string;
  name: string;
  key: string;
}

/** The network a CloudNet node waits in for its install, with the node's name. */
export interface WaitingNetwork extends NetworkOption {
  nodeName: string;
}

/** Why the panel refused to add a node, said in the user's language when it names a code. */
const ADD_REFUSALS = new Set([
  "NODE_ENROLLED",
  "NODE_BEING_ADDED",
  "NETWORK_HAS_NODE",
  "NETWORK_KEY_TAKEN",
  "WAITING_OTHER_NETWORK",
  "WAITING_OTHER_ROLE",
]);

function addError(body: { error?: string; code?: string }, t: TFunction): string {
  if (body.code && ADD_REFUSALS.has(body.code)) return t(`admin.nodes.dialog.errors.${body.code}`);
  return body.error ?? t("admin.nodes.errors.add");
}

/** Same rule as the panel's: lower-case letters and digits in groups joined by single dashes; 2–32. */
const NETWORK_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The ports the panel does not give a CloudNet proxy: CloudNet's own and WireGuard's (and all below 1024). */
const RESERVED_PORTS = new Set([1410, 2812, 51820]);

function isProxyPort(value: string): boolean {
  if (!/^\d{1,5}$/.test(value.trim())) return false;
  const port = Number(value.trim());
  return port >= 1024 && port <= 65535 && !RESERVED_PORTS.has(port);
}

/** Same rule as the panel's: lower-case letters, digits, dashes; 1–40; no dash at either end. */
const NODE_NAME = /^(?:[a-z0-9][a-z0-9-]{0,38}[a-z0-9]|[a-z0-9])$/;

const SETUP_TEXT: Record<Extract<SetupView, { ready: false }>["reason"], [string, string]> = {
  missing: ["admin.nodes.setup.missing", "admin.nodes.setup.missingHint"],
  "not-https": ["admin.nodes.setup.notHttps", "admin.nodes.setup.notHttpsHint"],
  "no-runner-image": ["admin.nodes.setup.noRunnerImage", "admin.nodes.setup.noRunnerImageHint"],
};

/** Which projects may place servers on a node, in a line. */
function openTo(node: NodeView, projects: ProjectOption[], t: TFunction): string {
  if (node.allowedProjects == null) return t("admin.nodes.openToAll");
  if (node.allowedProjects.length === 0) return t("admin.nodes.openToNone");
  const names = node.allowedProjects.map((key) => projects.find((p) => p.key === key)?.name ?? key);
  return t("admin.nodes.openToSome", { projects: names.join(", ") });
}

function stateBadge(node: NodeView, t: TFunction) {
  if (node.state === "revoked") return <StatusBadge variant="stopped">{t("admin.nodes.revoked")}</StatusBadge>;
  if (node.state === "pending") return <StatusBadge variant="default">{t("admin.nodes.pending")}</StatusBadge>;
  return node.online ? (
    <StatusBadge variant="running">{t("admin.nodes.online")}</StatusBadge>
  ) : (
    <StatusBadge variant="disabled">{t("admin.nodes.offline")}</StatusBadge>
  );
}

// ---------------------------------------------------------------------------
// Adding a node
// ---------------------------------------------------------------------------

interface Added {
  nodeId: string;
  nodeName: string;
  expiresAt: string;
  command: string;
}

function AddNodeDialog({
  open,
  onClose,
  pollMs,
  setup,
  cloudnetSetup,
  networks,
  waitingNetworks,
}: {
  open: boolean;
  onClose: (changed: boolean) => void;
  pollMs: number;
  setup: SetupView;
  cloudnetSetup: CloudnetSetupView;
  networks: NetworkOption[];
  /** A CloudNet node added again by its name keeps the network it waits in. */
  waitingNetworks: WaitingNetwork[];
}) {
  const { t, locale } = useLocale();
  const startRole = setup.ready || !cloudnetSetup.ready ? "servers" : "cloudnet";
  const [name, setName] = useState("");
  const [role, setRole] = useState<"servers" | "cloudnet">(startRole);
  const [networkMode, setNetworkMode] = useState<"existing" | "new">(networks.length ? "existing" : "new");
  const [networkId, setNetworkId] = useState(networks[0]?.id ?? "");
  const [networkName, setNetworkName] = useState("");
  const [networkKey, setNetworkKey] = useState("");
  const [proxyPort, setProxyPort] = useState("25565");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<Added | null>(null);
  const [status, setStatus] = useState<"waiting" | "online" | "expired">("waiting");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) {
      setName("");
      setRole(startRole);
      setNetworkMode(networks.length ? "existing" : "new");
      setNetworkId(networks[0]?.id ?? "");
      setNetworkName("");
      setNetworkKey("");
      setProxyPort("25565");
      setError(null);
      setAdded(null);
      setStatus("waiting");
      setCopied(false);
    }
  }, [open, startRole, networks]);

  // Live wait: ask the panel whether the node came online.
  useEffect(() => {
    if (!added || status !== "waiting") return;
    let stopped = false;
    const timer = setInterval(async () => {
      if (Date.parse(added.expiresAt) < Date.now()) {
        setStatus("expired");
        return;
      }
      try {
        const res = await fetch(`/api/nodes/${added.nodeId}`);
        if (!res.ok || stopped) return;
        const body = (await res.json()) as { online?: boolean };
        if (body.online && !stopped) setStatus("online");
      } catch {
        // asked again shortly
      }
    }, pollMs);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [added, status, pollMs]);

  // A CloudNet node that waits for its install, added again: a new command, in its network.
  const waiting = waitingNetworks.find((w) => w.nodeName === name) ?? null;
  const cloudnet = role === "cloudnet" || waiting !== null;
  const networkValid = waiting
    ? true
    : networkMode === "existing"
      ? networks.some((n) => n.id === networkId)
      : networkName.trim().length >= 1 &&
        networkName.trim().length <= 40 &&
        networkKey.length >= 2 &&
        networkKey.length <= 32 &&
        NETWORK_KEY.test(networkKey);
  const roleReady = cloudnet ? cloudnetSetup.ready : setup.ready;
  const valid = NODE_NAME.test(name) && roleReady && (!cloudnet || (networkValid && isProxyPort(proxyPort)));

  const create = async () => {
    setBusy(true);
    setError(null);
    const payload = cloudnet
      ? {
          name,
          role: "cloudnet",
          network: waiting
            ? { id: waiting.id }
            : networkMode === "existing"
              ? { id: networkId }
              : { name: networkName.trim(), key: networkKey },
          proxyPort: Number(proxyPort.trim()),
        }
      : { name };
    try {
      const res = await fetch("/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as Partial<Added> & { error?: string; code?: string };
      if (!res.ok) {
        setError(addError(body, t));
        return;
      }
      setAdded(body as Added);
    } catch {
      setError(t("admin.nodes.errors.add"));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!added) return;
    await copyToClipboard(added.command);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const until = added
    ? new Date(added.expiresAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : "";

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose(!!added)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("admin.nodes.dialog.title")}</DialogTitle>
          <DialogDescription>{t("admin.nodes.dialog.description")}</DialogDescription>
        </DialogHeader>

        {!added ? (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid && !busy) void create();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="node-name">{t("admin.nodes.dialog.name")}</Label>
              <Input
                id="node-name"
                value={name}
                autoFocus
                autoComplete="off"
                maxLength={40}
                placeholder={t("admin.nodes.dialog.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t("admin.nodes.dialog.nameHint")}</p>
            </div>
            <fieldset className="grid gap-2">
              <legend className="mb-2 text-sm font-medium leading-none">{t("admin.nodes.dialog.roleQuestion")}</legend>
              <div className="grid grid-cols-2 gap-1 rounded-lg border border-input bg-control p-1">
                {(["servers", "cloudnet"] as const).map((r) => {
                  // A waiting CloudNet node is added again as one.
                  const ready = r === "cloudnet" ? cloudnetSetup.ready : setup.ready && !waiting;
                  return (
                    <label
                      key={r}
                      className={cn(
                        "cursor-pointer rounded-md px-3 py-1.5 text-center text-sm font-medium transition-colors",
                        "has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/25",
                        !ready && "cursor-not-allowed opacity-50",
                        (cloudnet ? "cloudnet" : "servers") === r
                          ? "bg-secondary text-foreground shadow-z1"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <input
                        type="radio"
                        name="node-role"
                        className="sr-only"
                        checked={(cloudnet ? "cloudnet" : "servers") === r}
                        disabled={!ready}
                        onChange={() => setRole(r)}
                      />
                      {t(`admin.nodes.role.${r}`)}
                    </label>
                  );
                })}
              </div>
              {!cloudnetSetup.ready && cloudnetSetup.reason === "no-cloudnet-runner" && (
                <p className="text-xs text-muted-foreground">{t("admin.nodes.setup.noCloudnetRunner")}</p>
              )}
            </fieldset>
            {cloudnet ? (
              <>
                <fieldset className="space-y-2">
                  <legend className="mb-2 text-sm font-medium leading-none">{t("admin.nodes.dialog.network")}</legend>
                  {waiting && (
                    <>
                      <select
                        aria-label={t("admin.nodes.dialog.network")}
                        value={waiting.id}
                        disabled
                        className="h-10 rounded-md border border-input bg-card px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value={waiting.id}>
                          {waiting.name} ({waiting.key})
                        </option>
                      </select>
                      <p className="text-xs text-muted-foreground">
                        {t("admin.nodes.dialog.waitingNetwork", { name: waiting.nodeName })}
                      </p>
                    </>
                  )}
                  {!waiting && networks.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="radio"
                          name="node-network-mode"
                          checked={networkMode === "existing"}
                          onChange={() => setNetworkMode("existing")}
                        />
                        <select
                          aria-label={t("admin.nodes.dialog.network")}
                          value={networkId}
                          disabled={networkMode !== "existing"}
                          onChange={(e) => setNetworkId(e.target.value)}
                          className="h-10 rounded-md border border-input bg-card px-3 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {networks.map((n) => (
                            <option key={n.id} value={n.id}>
                              {n.name} ({n.key})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="radio"
                          name="node-network-mode"
                          checked={networkMode === "new"}
                          onChange={() => setNetworkMode("new")}
                        />
                        {t("admin.nodes.dialog.newNetwork")}
                      </label>
                    </div>
                  )}
                  {!waiting && networkMode === "new" && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="node-network-name">{t("admin.nodes.dialog.networkName")}</Label>
                        <Input
                          id="node-network-name"
                          value={networkName}
                          autoComplete="off"
                          maxLength={40}
                          onChange={(e) => setNetworkName(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="node-network-key">{t("admin.nodes.dialog.networkKey")}</Label>
                        <Input
                          id="node-network-key"
                          value={networkKey}
                          autoComplete="off"
                          maxLength={32}
                          onChange={(e) => setNetworkKey(e.target.value)}
                        />
                      </div>
                      <p className="text-xs text-muted-foreground sm:col-span-2">
                        {t("admin.nodes.dialog.networkKeyHint")}
                      </p>
                    </div>
                  )}
                </fieldset>
                <div className="space-y-1.5">
                  <Label htmlFor="node-proxy-port">{t("admin.nodes.dialog.proxyPort")}</Label>
                  <Input
                    id="node-proxy-port"
                    inputMode="numeric"
                    autoComplete="off"
                    className="w-32"
                    maxLength={5}
                    value={proxyPort}
                    onChange={(e) => setProxyPort(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">{t("admin.nodes.dialog.proxyPortHint")}</p>
                </div>
                <p className="text-xs text-muted-foreground">{t("admin.nodes.dialog.cloudnetHint")}</p>
              </>
            ) : (
              <>
                <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-warning">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{t("admin.nodes.dialog.rootWarning")}</span>
                </div>
                <p className="text-xs text-muted-foreground">{t("admin.nodes.dialog.requirements")}</p>
              </>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onClose(false)}>
                {t("admin.nodes.cancel")}
              </Button>
              <Button type="submit" disabled={!valid || busy}>
                {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                {t("admin.nodes.dialog.create")}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-sm font-medium text-foreground/80">{t("admin.nodes.dialog.commandTitle")}</p>
              <div className="flex items-start gap-2">
                <code className="min-w-0 flex-1 break-all rounded-md border border-input bg-control px-3 py-2 font-mono text-xs leading-relaxed">
                  {added.command}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={copy}
                  title={copied ? t("admin.nodes.dialog.copied") : t("admin.nodes.dialog.copy")}
                >
                  {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{t("admin.nodes.dialog.commandHint", { time: until })}</p>
            </div>
            <div
              className={cn(
                "flex items-center gap-2 rounded-md border px-3 py-2 text-sm",
                status === "online" && "border-success/40 bg-success-muted text-success",
                status === "waiting" && "border-border text-muted-foreground",
                status === "expired" && "border-destructive/40 bg-destructive-muted text-destructive",
              )}
              aria-live="polite"
            >
              {status === "waiting" && <Loader2 className="h-4 w-4 animate-spin" />}
              {status === "online" && <CheckCircle2 className="h-4 w-4" />}
              {status === "expired" && <AlertTriangle className="h-4 w-4" />}
              <span>
                {status === "waiting" && t("admin.nodes.dialog.waiting")}
                {status === "online" && t("admin.nodes.dialog.online", { name: added.nodeName })}
                {status === "expired" && t("admin.nodes.dialog.expired")}
              </span>
            </div>
            <DialogFooter>
              <Button type="button" onClick={() => onClose(true)}>
                {t("admin.nodes.close")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const NO_CLOUDNET: CloudnetSetupView = { ready: false, reason: "no-cloudnet-runner" };

export function NodesPanel({
  initialLocal,
  initialNodes,
  setup,
  cloudnetSetup = NO_CLOUDNET,
  initialNetworks = [],
  initialWaitingNetworks = [],
  projects = [],
  pollMs = 2_000,
  updateCommand: initialUpdateCommand = null,
}: {
  initialLocal: LocalHostView;
  initialNodes: NodeView[];
  setup: SetupView;
  /** Whether CloudNet nodes can be added. */
  cloudnetSetup?: CloudnetSetupView;
  /** The networks a new CloudNet node may join. */
  initialNetworks?: NetworkOption[];
  /** The networks CloudNet nodes wait in for their install, by node name. */
  initialWaitingNetworks?: WaitingNetwork[];
  /** The projects a node can be limited to. */
  projects?: ProjectOption[];
  /** How often the add dialog asks whether the node came online. */
  pollMs?: number;
  /** The command that updates a runner by hand on its node; null without the panel's https address. */
  updateCommand?: string | null;
}) {
  const { t } = useLocale();
  const [local, setLocal] = useState(initialLocal);
  const [nodes, setNodes] = useState(initialNodes);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<NodeView | null>(null);
  const [editing, setEditing] = useState<NodeView | null>(null);
  const [armed, setArmed] = useState(false);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [removing, setRemoving] = useState<NodeView | null>(null);
  const [networks, setNetworks] = useState(initialNetworks);
  const [waitingNetworks, setWaitingNetworks] = useState(initialWaitingNetworks);
  const [portsOf, setPortsOf] = useState<NodeView | null>(null);
  const [restarting, setRestarting] = useState<NodeView | null>(null);
  const [restartBusy, setRestartBusy] = useState(false);
  const [updateCommand, setUpdateCommand] = useState(initialUpdateCommand);
  const [updatingAll, setUpdatingAll] = useState(false);
  // "Empty this host": the host chosen, a run going on per host, and a tick that makes the rows ask again.
  const [emptying, setEmptying] = useState<EmptySource | null>(null);
  const [emptyBusy, setEmptyBusy] = useState<Record<string, boolean>>({});
  const [emptyTick, setEmptyTick] = useState(0);
  const onEmptyBusy = useCallback(
    (id: string, busy: boolean) => setEmptyBusy((prev) => (prev[id] === busy ? prev : { ...prev, [id]: busy })),
    [],
  );
  const mounted = useRef(true);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await fetch("/api/nodes");
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as {
          local: LocalHostView;
          nodes: NodeView[];
          updateCommand?: string | null;
          networks?: NetworkOption[];
          waitingNetworks?: WaitingNetwork[];
        };
        if (!mounted.current) return;
        setLocal(body.local);
        setNodes(body.nodes);
        if (body.networks) setNetworks(body.networks);
        if (body.waitingNetworks) setWaitingNetworks(body.waitingNetworks);
        if (body.updateCommand !== undefined) setUpdateCommand(body.updateCommand);
      } catch {
        if (!quiet) toast.error(t("admin.nodes.errors.load"));
      } finally {
        if (!quiet && mounted.current) setLoading(false);
      }
    },
    [t],
  );

  // Online or not changes on its own: look again now and then, more often while a runner updates.
  const updating = nodes.some((n) => n.update?.state === "running");
  useEffect(() => {
    mounted.current = true;
    const timer = setInterval(() => void load(true), updating ? 3_000 : 15_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load, updating]);

  const updateAll = async () => {
    setUpdatingAll(true);
    try {
      const res = await fetch("/api/nodes/update", { method: "POST" });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { started: string[]; skipped: { nodeId: string; reason: string }[] };
      // Each node left out, by name, with why.
      const SKIP_REASONS = ["NODE_BUSY", "NODE_UNREACHABLE", "UPDATE_BY_HAND", "UPDATE_RUNNING", "RUNNER_TOO_NEW"];
      const list = body.skipped
        .map(({ nodeId, reason }) => {
          const name = nodes.find((n) => n.id === nodeId)?.name ?? nodeId;
          const why = t(`admin.nodes.runner.skipReasons.${SKIP_REASONS.includes(reason) ? reason : "FAILED"}`);
          return `${name}: ${why}`;
        })
        .join("; ");
      const skipped =
        body.skipped.length > 0
          ? t("admin.nodes.runner.allSkipped", { count: String(body.skipped.length), list })
          : undefined;
      if (body.started.length > 0) {
        toast.success(t("admin.nodes.runner.allStarted", { count: String(body.started.length) }), {
          description: skipped,
        });
      } else {
        toast.error(t("admin.nodes.runner.noneStarted"), { description: skipped });
      }
      await load(true);
    } catch {
      toast.error(t("admin.nodes.errors.update"));
    } finally {
      setUpdatingAll(false);
    }
  };

  const revoke = async () => {
    if (!revoking) return;
    setRevokeBusy(true);
    try {
      const res = await fetch(`/api/nodes/${revoking.id}/revoke`, { method: "POST" });
      if (!res.ok) throw new Error(String(res.status));
      toast.success(t("admin.nodes.revokedToast", { name: revoking.name }));
      setRevoking(null);
      setArmed(false);
      await load(true);
    } catch {
      toast.error(t("admin.nodes.errors.revoke"));
    } finally {
      setRevokeBusy(false);
    }
  };

  const restartCloudnet = async () => {
    if (!restarting) return;
    setRestartBusy(true);
    try {
      const res = await fetch(`/api/nodes/${restarting.id}/cloudnet/restart`, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { error?: string; outcome?: string };
      if (!res.ok) {
        toast.error(
          body.outcome === "unknown" ? t("admin.nodes.cloudnet.restartUnknown") : (body.error ?? t("admin.nodes.errors.restart")),
        );
        return;
      }
      toast.success(t("admin.nodes.cloudnet.restarting", { name: restarting.name }));
      setRestarting(null);
    } catch {
      toast.error(t("admin.nodes.errors.restart"));
    } finally {
      setRestartBusy(false);
    }
  };

  const problem = setup.ready ? null : SETUP_TEXT[setup.reason];
  // Servers nodes, for what only they have (runner images, servers to move).
  const serversNodes = nodes.filter((n) => !isCloudnet(n));

  return (
    <div className="space-y-6">
      <PageHeader
        title={t("admin.nodes.title")}
        description={t("admin.nodes.subtitle")}
        actions={
          <div className="flex items-center gap-2">
            {serversNodes.some(canUpdateFromHere) && (
              <Button variant="outline" size="sm" onClick={() => void updateAll()} disabled={updatingAll}>
                {updatingAll ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUpCircle className="mr-2 h-4 w-4" />
                )}
                {t("admin.nodes.runner.updateAll")}
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={cn("mr-2 h-4 w-4", loading && "animate-spin")} />
              {t("admin.nodes.refresh")}
            </Button>
            <Button
              size="sm"
              onClick={() => setAdding(true)}
              disabled={!setup.ready && !cloudnetSetup.ready}
              className="shadow-z1"
            >
              <Plus className="mr-2 h-4 w-4" />
              {t("admin.nodes.add")}
            </Button>
          </div>
        }
      />

      {problem && (
        <div className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="space-y-1">
            <p className="font-medium text-foreground">{t(problem[0])}</p>
            <p className="text-muted-foreground">{t(problem[1])}</p>
          </div>
        </div>
      )}

      <RunnerBanner nodes={serversNodes} t={t} />

      <div className="space-y-2">
        <Card data-testid="node-row" className="animate-fade-in">
          <CardContent className="flex items-center gap-4 p-4">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-muted text-brand ring-2 ring-brand/40">
              <Server className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium">{t("admin.nodes.localName")}</p>
                {local.switchedOff ? (
                  <StatusBadge variant="disabled">{t("admin.nodes.switchedOff")}</StatusBadge>
                ) : (
                  <StatusBadge variant="running">{t("admin.nodes.online")}</StatusBadge>
                )}
                {local.serverHardening !== undefined && <HardeningBadge hardens={local.serverHardening} />}
                <span className="text-xs text-muted-foreground">
                  {t(local.switchedOff ? "admin.nodes.localOffHint" : "admin.nodes.localHint")}
                </span>
              </div>
              <p className="text-sm text-muted-foreground">{t("admin.nodes.panelVersion", { version: local.version })}</p>
              <HostFigures capacity={local.capacity} serverCount={local.serverCount} className="mt-1" />
            </div>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`${t("admin.nodes.empty.action")} ${t("admin.nodes.localName")}`}
              disabled={!!emptyBusy[local.id] || !serversNodes.some((n) => n.state === "active")}
              onClick={() => setEmptying({ id: local.id, name: null })}
            >
              <ArrowRightLeft className="mr-1 h-4 w-4" />
              {t("admin.nodes.empty.action")}
            </Button>
          </CardContent>
          <EmptyHostRun
            hostId={local.id}
            projects={projects}
            refreshKey={emptyTick}
            onBusyChange={onEmptyBusy}
            onSettled={() => void load(true)}
          />
        </Card>

        {nodes.length === 0 && (
          <EmptyState
            icon={<ServerCog className="h-6 w-6" />}
            title={t("admin.nodes.noNodes")}
            description={t("admin.nodes.noNodesDesc")}
            className="py-10"
          />
        )}

        {nodes.map((node) => (
          <Card
            key={node.id}
            data-testid="node-row"
            interactive
            className={cn("animate-fade-in", node.state === "revoked" && "opacity-60")}
          >
            <CardContent className="flex items-center gap-4 p-4">
              <div
                className={cn(
                  "flex h-10 w-10 shrink-0 items-center justify-center rounded-full ring-2",
                  node.state === "active" && node.online
                    ? "bg-brand-muted text-brand ring-brand/40"
                    : "bg-muted text-muted-foreground ring-border",
                )}
              >
                <ServerCog className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-medium">{node.name}</p>
                  <StatusBadge variant="default" hideDot>
                    {isCloudnet(node) ? t("admin.nodes.role.cloudnet") : t("admin.nodes.role.servers")}
                  </StatusBadge>
                  {stateBadge(node, t)}
                  <RunnerBadge node={node} t={t} />
                  {node.state === "active" && !isCloudnet(node) && (
                    <HardeningBadge hardens={node.serverHardening} runnerNeedsUpdate={needsUpdate(node)} />
                  )}
                  {node.hostname && <span className="font-mono text-xs text-muted-foreground">{node.hostname}</span>}
                </div>
                {node.runnerVersion && (
                  <p className="text-sm text-muted-foreground">
                    {t("admin.nodes.runnerVersion", { version: node.runnerVersion })}
                  </p>
                )}
                {isCloudnet(node) && (node.cloudnetVersion || node.network) && (
                  <p className="text-sm text-muted-foreground">
                    {node.cloudnetVersion && t("admin.nodes.cloudnet.version", { version: node.cloudnetVersion })}
                    {node.cloudnetVersion && node.network && " · "}
                    {node.network && t("admin.nodes.cloudnet.network", { name: node.network.name })}
                  </p>
                )}
                {node.keyFingerprint && (
                  <p className="break-all font-mono text-xs text-muted-foreground">
                    {t("admin.nodes.key", { fingerprint: node.keyFingerprint })}
                  </p>
                )}
                {node.state === "active" && !isCloudnet(node) && (
                  <p className="text-xs text-muted-foreground">
                    {node.address ? (
                      <span className="font-mono">{t("admin.nodes.address", { address: node.address })}</span>
                    ) : (
                      t("admin.nodes.noAddress")
                    )}
                    {" · "}
                    {openTo(node, projects, t)}
                  </p>
                )}
                {node.state === "active" && !isCloudnet(node) && <NodeRouter node={node} />}
                {node.state === "active" && !isCloudnet(node) && <NodeFirewall node={node} />}
                {node.state !== "pending" && !isCloudnet(node) && (
                  <HostFigures capacity={node.capacity} serverCount={node.serverCount} className="mt-1" />
                )}
                <RunnerNote node={node} t={t} />
              </div>
              {!isCloudnet(node) && (
                <RunnerUpdateButton node={node} updateCommand={updateCommand} onStarted={() => void load(true)} />
              )}
              {node.state === "active" && isCloudnet(node) && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("admin.nodes.ports.action")} ${node.name}`}
                    disabled={!node.online}
                    onClick={() => setPortsOf(node)}
                  >
                    <DoorOpen className="mr-1 h-4 w-4" />
                    {t("admin.nodes.ports.action")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("admin.nodes.cloudnet.restart")} ${node.name}`}
                    disabled={!node.online}
                    onClick={() => setRestarting(node)}
                  >
                    <RotateCw className="mr-1 h-4 w-4" />
                    {t("admin.nodes.cloudnet.restart")}
                  </Button>
                </>
              )}
              {node.state === "active" && !isCloudnet(node) && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`${t("admin.nodes.empty.action")} ${node.name}`}
                  disabled={!node.online || !!emptyBusy[node.id]}
                  onClick={() => setEmptying({ id: node.id, name: node.name })}
                >
                  <ArrowRightLeft className="mr-1 h-4 w-4" />
                  {t("admin.nodes.empty.action")}
                </Button>
              )}
              {node.state !== "revoked" && !isCloudnet(node) && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`${t("admin.nodes.settings")} ${node.name}`}
                  onClick={() => setEditing(node)}
                >
                  <Settings2 className="mr-1 h-4 w-4" />
                  {t("admin.nodes.settings")}
                </Button>
              )}
              {node.state !== "revoked" && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`${t("admin.nodes.revoke")} ${node.name}`}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => {
                    setArmed(false);
                    setRevoking(node);
                  }}
                >
                  <ShieldOff className="mr-1 h-4 w-4" />
                  {t("admin.nodes.revoke")}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                aria-label={`${t("admin.nodes.removal.action")} ${node.name}`}
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setRemoving(node)}
              >
                <Trash2 className="mr-1 h-4 w-4" />
                {t("admin.nodes.removal.action")}
              </Button>
            </CardContent>
            {node.state === "active" && !isCloudnet(node) && (
              <EmptyHostRun
                hostId={node.id}
                projects={projects}
                refreshKey={emptyTick}
                onBusyChange={onEmptyBusy}
                onSettled={() => void load(true)}
              />
            )}
          </Card>
        ))}
      </div>

      <EmptyHostDialog
        source={emptying}
        local={local}
        nodes={serversNodes}
        onClose={(started) => {
          setEmptying(null);
          if (started) setEmptyTick((n) => n + 1);
        }}
      />

      <NodeRemoveDialog
        node={removing}
        onClose={(changed) => {
          setRemoving(null);
          if (changed) void load(true);
        }}
      />

      <NodeSettingsDialog
        node={editing}
        projects={projects}
        onClose={(changed) => {
          setEditing(null);
          if (changed) void load(true);
        }}
      />

      <NodePortsDialog node={portsOf} onClose={() => setPortsOf(null)} />

      <Dialog open={!!restarting} onOpenChange={(next) => !next && setRestarting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("admin.nodes.cloudnet.restartTitle", { name: restarting?.name ?? "" })}</DialogTitle>
            <DialogDescription>{t("admin.nodes.cloudnet.restartConfirm")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestarting(null)}>
              {t("admin.nodes.cancel")}
            </Button>
            <Button variant="destructive" disabled={restartBusy} onClick={() => void restartCloudnet()}>
              {restartBusy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <RotateCw className="mr-1 h-4 w-4" />}
              {t("admin.nodes.cloudnet.restart")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AddNodeDialog
        open={adding}
        pollMs={pollMs}
        setup={setup}
        cloudnetSetup={cloudnetSetup}
        networks={networks}
        waitingNetworks={waitingNetworks}
        onClose={(changed) => {
          setAdding(false);
          if (changed) void load(true);
        }}
      />

      <Dialog
        open={!!revoking}
        onOpenChange={(next) => {
          if (!next) {
            setRevoking(null);
            setArmed(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("admin.nodes.revokeTitle", { name: revoking?.name ?? "" })}</DialogTitle>
            <DialogDescription>{t("admin.nodes.revokeDesc")}</DialogDescription>
          </DialogHeader>
          {(revoking?.serverCount ?? 0) > 0 && (
            <p className="rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-foreground">
              {t("admin.nodes.revokeServers", { count: String(revoking?.serverCount ?? 0) })}
            </p>
          )}
          {revoking && isCloudnet(revoking) ? (
            <CloudnetResidue node={revoking} />
          ) : (
            <p className="text-sm text-muted-foreground">{t("admin.nodes.revokeMoves")}</p>
          )}
          {armed && (
            <div className="flex animate-shake items-start gap-2 rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-sm text-destructive">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t("admin.nodes.revokeArmed")}</span>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setRevoking(null);
                setArmed(false);
              }}
            >
              {t("admin.nodes.cancel")}
            </Button>
            <Button
              variant="destructive"
              className={cn(armed && "animate-glow")}
              disabled={revokeBusy}
              onClick={() => (armed ? void revoke() : setArmed(true))}
            >
              {revokeBusy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ShieldOff className="mr-1 h-4 w-4" />}
              {t("admin.nodes.revoke")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
