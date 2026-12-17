"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle, DoorOpen, Link2, Loader2, MapPin, Plus, RefreshCw, ServerCog, ServerOff, ShieldOff, TerminalSquare } from "lucide-react";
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
import { StatusBadge } from "@/components/ui/status-badge";
import { CloudnetResidue } from "@/components/admin/cloudnet-residue";
import { LocalNodeBadge } from "@/components/admin/local-node-badge";
import { NodePortsDialog } from "@/components/admin/node-ports-dialog";
import { RunnerBadge, RunnerNote, RunnerUpdateButton, type RunnerNode, type RunnerSupportView } from "@/components/admin/node-runner";
import { useLocale } from "@/context/locale-context";
import type { ClusterView } from "@/lib/networks/cluster-types";
import { cn } from "@/lib/utils";
import { AddNetworkNodeDialog } from "./add-network-node-dialog";
import { networkErrorText } from "./error-text";
import { SetupProblemText } from "./install-command";
import { LocalNodeCard } from "./local-node-card";
import { ConnectNodeDialog, NodeEndpointDialog, RemoveNodeDialog, StandaloneDialog } from "./network-cluster-dialogs";
import { NetworkCloudnetCard, type CloudnetView } from "./network-cloudnet-card";
import { NetworkClusterStatus } from "./network-cluster-status";
import { useNetworkCluster } from "./use-network-cluster";
import type { CloudnetSetupView } from "./network-wizard";
import { UninstallCommands, type CloudnetUninstall } from "./node-commands";

interface NetworkNodeView {
  id: string;
  name: string;
  state: "pending" | "active" | "revoked" | "removed";
  online: boolean;
  cloudnetVersion: string | null;
  /** It runs on the panel's own machine (#64). */
  local?: boolean;
}

interface RunnerView {
  version: string | null;
  support: RunnerSupportView | null;
  updatesItself: boolean;
  update: { state: "running" | "failed"; at: string; error: string | null } | null;
}

interface NodesAnswer {
  nodes: NetworkNodeView[];
  canManage: boolean;
  setup: CloudnetSetupView;
  /** Whether a CloudNet node may still be added on the panel's own machine; only for who may add one. */
  localPlace?: "free" | "taken";
  /** The network's CloudNet version, and its update. */
  cloudnet?: CloudnetView;
  /** What each active node's runner needs, by node id, and how one is updated by hand; null for who may not manage nodes. */
  runners?: Record<string, RunnerView> | null;
  runnerUpdateCommand?: string | null;
  /** What takes a node off its machine; null for who may not manage nodes. */
  uninstall?: CloudnetUninstall | null;
}

/** How often the list is asked again, and while something is being updated. */
const REFRESH_MS = 15_000;
const REFRESH_UPDATING_MS = 5_000;

/** A node as the runner's badge, note and button take it (the same as on the admin's page); they draw nothing without a runner. */
function runnerNode(node: NetworkNodeView, runner: RunnerView | undefined): RunnerNode {
  return {
    id: node.id,
    name: node.name,
    state: node.state,
    connected: node.online,
    runnerSupport: runner?.support,
    updatesItself: runner?.updatesItself,
    update: runner?.update,
  };
}

/**
 * The Nodes tab (#57): the network's CloudNet nodes, with their state and
 * CloudNet version. Who also holds the global nodes.manage (`canManage`,
 * from the server) can add a node here, revoke one, open or close its
 * ports, and update its runner and the network's CloudNet (#65); for everyone
 * else those controls are not drawn. The server decides on every call all
 * the same.
 */
export function NetworkNodesPanel({ networkKey, canUseTemplates = false }: { networkKey: string; canUseTemplates?: boolean }) {
  const { t } = useLocale();
  const router = useRouter();
  // The loader must not change with the router object, or it would load again at every render.
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  });
  const [data, setData] = useState<NodesAnswer | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  // The add dialog: open for a new node, or for a new command of a node that waits (its name).
  const [adding, setAdding] = useState<{ fixedName?: string } | null>(null);
  // The last quiet refresh failed: the list shown is older than it looks.
  const [stale, setStale] = useState(false);
  const [revoking, setRevoking] = useState<NetworkNodeView | null>(null);
  const [armed, setArmed] = useState(false);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [portsOf, setPortsOf] = useState<NetworkNodeView | null>(null);
  const [uninstallOf, setUninstallOf] = useState<NetworkNodeView | null>(null);
  // What a cluster's dialog is open for (#63).
  const [clusterDialog, setClusterDialog] = useState<{ kind: "connect" | "endpoint" | "remove" | "standalone"; id: string } | null>(null);
  const mounted = useRef(true);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await fetch(`/api/networks/${networkKey}/nodes`, {
          cache: "no-store",
        });
        // Not in the network any more (removed, or it was deleted): nothing here to show.
        if (res.status === 404 && mounted.current) {
          routerRef.current.replace("/networks");
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as NodesAnswer;
        if (!mounted.current) return;
        setData(body);
        setFailed(false);
        setStale(false);
      } catch {
        if (!mounted.current) return;
        if (quiet) setStale(true);
        else setFailed(true);
      } finally {
        if (mounted.current && !quiet) setLoading(false);
      }
    },
    [networkKey],
  );

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const updating =
    data?.cloudnet?.update?.state === "running" || Object.values(data?.runners ?? {}).some((r) => r.update?.state === "running");
  useEffect(() => {
    const timer = setInterval(() => void load(true), updating ? REFRESH_UPDATING_MS : REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, updating]);

  const closeRevoke = () => {
    setRevoking(null);
    setArmed(false);
    setRevokeError(null);
  };

  const revoke = async () => {
    if (!revoking) return;
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}/nodes/${revoking.id}/revoke`, { method: "POST" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status === 404 && body.code === "NETWORK_NOT_FOUND") {
          routerRef.current.replace("/networks");
          return;
        }
        if (res.status === 404) await load(true);
        setRevokeError(networkErrorText(body, t, t("networks.nodes.errors.revoke")));
        return;
      }
      toast.success(t("networks.nodes.revokedToast", { name: revoking.name }));
      // What runs on the machine is still there: the next step is its uninstall.
      if (revoking.state === "active") setUninstallOf(revoking);
      closeRevoke();
      void cluster.reload();
      await load(true);
    } catch {
      setRevokeError(t("networks.nodes.errors.revoke"));
    } finally {
      setRevokeBusy(false);
    }
  };

  const cluster = useNetworkCluster(networkKey, () => void load(true));
  const clusterChanged = () => {
    void cluster.reload();
    void load(true);
  };
  const changing = cluster.view?.job?.state === "running";
  const several = (data?.nodes.length ?? 0) > 1;

  const canManage = data?.canManage === true;
  const setup = data?.setup;
  const hasCloudnet = data?.nodes.some((n) => n.state === "active") || !!data?.cloudnet?.update;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{t("networks.nodes.subtitle")}</p>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn("mr-2 h-4 w-4", loading && "animate-spin")} />
            {t("networks.nodes.refresh")}
          </Button>
          {canManage && (
            <Button size="sm" className="shadow-z1" disabled={!setup?.ready} onClick={() => setAdding({})}>
              <Plus className="mr-2 h-4 w-4" />
              {t("networks.nodes.add")}
            </Button>
          )}
        </div>
      </div>

      {canManage && setup && !setup.ready && (
        <div className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="space-y-1">
            <SetupProblemText reason={setup.reason} />
          </div>
        </div>
      )}

      {failed && <p className="text-sm text-destructive">{t("networks.nodes.errors.load")}</p>}
      {stale && !failed && (
        <p role="status" className="text-sm text-warning">
          {t("networks.nodes.refreshFailed")}
        </p>
      )}

      {!data && !failed && (
        <p role="status" className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
          {t("networks.nodes.loading")}
        </p>
      )}

      {cluster.view && (
        <NetworkClusterStatus
          networkKey={networkKey}
          view={cluster.view}
          canManage={canManage}
          canUseTemplates={canUseTemplates}
          onChanged={clusterChanged}
          onStandalone={(node) => setClusterDialog({ kind: "standalone", id: node.id })}
        />
      )}
      {cluster.failed && several && (
        <p role="status" className="text-sm text-warning">
          {t("networkCluster.errors.load")}
        </p>
      )}

      {data && data.nodes.length === 0 && (
        <EmptyState
          icon={<ServerCog className="h-6 w-6" />}
          title={t("networks.nodes.none")}
          description={canManage ? t("networks.nodes.noneHint") : t("networks.nodes.noneHintNoManage")}
          className="py-10"
        />
      )}

      {data?.cloudnet && hasCloudnet && (
        <NetworkCloudnetCard
          networkKey={networkKey}
          cloudnet={data.cloudnet}
          canManage={canManage}
          onStarted={() => void load(true)}
        />
      )}

      <div className="space-y-2">
        {data?.nodes.map((node) => {
          const place = cluster.view?.nodes.find((one) => one.id === node.id);
          return (
          <Card key={node.id} data-testid="network-node-row" className={cn(node.state === "revoked" && "border-dashed bg-muted/50 grayscale")}>
            <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-2 p-4">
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
                  <p className="min-w-0 max-w-full truncate font-medium" title={node.name}>
                    {node.name}
                  </p>
                  {node.state === "revoked" ? (
                    <StatusBadge variant="stopped">{t("networks.nodes.revoked")}</StatusBadge>
                  ) : node.state === "pending" ? (
                    <StatusBadge variant="default">{t("networks.nodes.pending")}</StatusBadge>
                  ) : node.online ? (
                    <StatusBadge variant="running">{t("networks.nodes.online")}</StatusBadge>
                  ) : (
                    <StatusBadge variant="disabled">{t("networks.nodes.offline")}</StatusBadge>
                  )}
                  {node.local && <LocalNodeBadge />}
                  {place && node.state !== "pending" && (place.link !== "alone" || (several && node.state === "active")) && (
                    <StatusBadge hideDot variant={place.link === "connected" ? "enabled" : place.link === "apart" ? "stopped" : "default"}>
                      {t(`networkCluster.link.${place.link}`)}
                    </StatusBadge>
                  )}
                  {place?.first && several && (
                    <StatusBadge hideDot variant="default">
                      {t("networkCluster.first")}
                    </StatusBadge>
                  )}
                  {place?.outdated && (
                    <StatusBadge hideDot variant="default" className="bg-warning-muted text-warning">
                      {t("networkCluster.outdated")}
                    </StatusBadge>
                  )}
                  <RunnerBadge node={runnerNode(node, data.runners?.[node.id])} t={t} />
                </div>
                {node.cloudnetVersion && (
                  <p className="text-sm text-muted-foreground">
                    {t("networks.nodes.version", {
                      version: node.cloudnetVersion,
                    })}
                  </p>
                )}
                <RunnerNote node={runnerNode(node, data.runners?.[node.id])} byHand={data.runnerUpdateCommand ?? null} t={t} />
                {place?.address && (
                  <p className="text-sm text-muted-foreground">{t("networkCluster.address", { address: place.address })}</p>
                )}
              </div>
              <div className="flex w-full flex-wrap items-center justify-end gap-1 sm:ml-auto sm:w-auto">
                {canManage && place?.canConnect && (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`${t("networkCluster.actions.connect")} ${node.name}`}
                    disabled={changing}
                    onClick={() => setClusterDialog({ kind: "connect", id: node.id })}
                  >
                    <Link2 className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">{t("networkCluster.actions.connect")}</span>
                  </Button>
                )}
                {canManage && place && several && node.state === "active" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("networkCluster.actions.endpoint")} ${node.name}`}
                    title={t("networkCluster.actions.endpoint")}
                    disabled={changing}
                    onClick={() => setClusterDialog({ kind: "endpoint", id: node.id })}
                  >
                    <MapPin className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">{t("networkCluster.actions.endpoint")}</span>
                  </Button>
                )}
                {canManage && (
                  <RunnerUpdateButton
                    node={runnerNode(node, data.runners?.[node.id])}
                    label={t("networkUpdates.updateRunner")}
                    updateCommand={data.runnerUpdateCommand ?? null}
                    updateUrl={`/api/networks/${networkKey}/nodes/${node.id}/update`}
                    errorText={(body) => networkErrorText(body, t, t("networkUpdates.errors.update"))}
                    onStarted={() => void load(true)}
                  />
                )}
                {canManage && node.state === "pending" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("networks.nodes.newCommand")} ${node.name}`}
                    title={t("networks.nodes.newCommand")}
                    disabled={!setup?.ready}
                    onClick={() => setAdding({ fixedName: node.name })}
                  >
                    <TerminalSquare className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">{t("networks.nodes.newCommand")}</span>
                  </Button>
                )}
                {canManage && node.state === "active" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("networks.nodes.ports")} ${node.name}`}
                    disabled={!node.online}
                    onClick={() => setPortsOf(node)}
                  >
                    <DoorOpen className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">{t("networks.nodes.ports")}</span>
                  </Button>
                )}
                {canManage && node.state === "revoked" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("networkUpdates.uninstall.show")} ${node.name}`}
                    onClick={() => setUninstallOf(node)}
                  >
                    <TerminalSquare className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">{t("networkUpdates.uninstall.show")}</span>
                  </Button>
                )}
                {canManage && node.state !== "revoked" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("networks.nodes.revoke")} ${node.name}`}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => {
                      setArmed(false);
                      setRevokeError(null);
                      setRevoking(node);
                    }}
                  >
                    <ShieldOff className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">{t("networks.nodes.revoke")}</span>
                  </Button>
                )}
                {canManage && place && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("networkCluster.actions.remove")} ${node.name}`}
                    title={t("networkCluster.actions.remove")}
                    disabled={changing}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => setClusterDialog({ kind: "remove", id: node.id })}
                  >
                    <ServerOff className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">{t("networkCluster.actions.remove")}</span>
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
          );
        })}
      </div>

      {data?.nodes.some((node) => node.local && node.state === "active") && (
        <LocalNodeCard networkKey={networkKey} clustered={cluster.view?.clustered === true} />
      )}

      {canManage && (
        <>
          <AddNetworkNodeDialog
            networkKey={networkKey}
            open={adding !== null}
            fixedName={adding?.fixedName}
            localPlace={data?.localPlace}
            onAdded={() => void load(true)}
            onClose={(changed) => {
              setAdding(null);
              if (changed) void load(true);
            }}
          />

          <NodePortsDialog
            node={portsOf}
            portsUrl={portsOf ? `/api/networks/${networkKey}/nodes/${portsOf.id}/ports` : undefined}
            onClose={() => setPortsOf(null)}
          />

          <Dialog open={!!uninstallOf} onOpenChange={(next) => !next && setUninstallOf(null)}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("networkUpdates.uninstall.title", { name: uninstallOf?.name ?? "" })}</DialogTitle>
                <DialogDescription>{t("networkUpdates.uninstall.desc")}</DialogDescription>
              </DialogHeader>
              {data?.uninstall && <UninstallCommands commands={data.uninstall} />}
              <DialogFooter>
                <Button onClick={() => setUninstallOf(null)}>{t("networks.nodes.close")}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {clusterDialog && cluster.view && (
            <ClusterDialog
              key={`${clusterDialog.kind} ${clusterDialog.id}`}
              kind={clusterDialog.kind}
              nodeId={clusterDialog.id}
              networkKey={networkKey}
              view={cluster.view}
              onClose={() => setClusterDialog(null)}
              onChanged={clusterChanged}
            />
          )}

          <Dialog open={!!revoking} onOpenChange={(next) => !next && closeRevoke()}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {t("networks.nodes.revokeTitle", {
                    name: revoking?.name ?? "",
                  })}
                </DialogTitle>
                <DialogDescription>{t("networks.nodes.revokeDesc")}</DialogDescription>
              </DialogHeader>
              {revoking?.local && <p className="text-sm text-muted-foreground">{t("nodes.local.leaves")}</p>}
              {revoking && several && <p className="text-sm text-muted-foreground">{t("networkCluster.stillIn.note")}</p>}
              {revoking && !revoking.local && (
                <CloudnetResidue node={revoking} portsUrl={`/api/networks/${networkKey}/nodes/${revoking.id}/ports`} />
              )}
              {armed && (
                <div className="flex animate-shake items-start gap-2 rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-sm text-destructive">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{t("networks.nodes.revokeArmed")}</span>
                </div>
              )}
              {revokeError && <p className="text-sm text-destructive">{revokeError}</p>}
              <DialogFooter>
                <Button variant="outline" onClick={closeRevoke}>
                  {t("networks.nodes.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  className={cn(armed && "animate-glow")}
                  disabled={revokeBusy}
                  onClick={() => (armed ? void revoke() : setArmed(true))}
                >
                  {revokeBusy ? (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  ) : (
                    <ShieldOff className="mr-1 h-4 w-4" />
                  )}
                  {t("networks.nodes.revoke")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  );
}

const CLUSTER_DIALOGS = { connect: ConnectNodeDialog, endpoint: NodeEndpointDialog, remove: RemoveNodeDialog };

/** The open dialog of a node's place in the cluster; none once the node is gone. */
function ClusterDialog({
  kind,
  nodeId,
  ...rest
}: {
  kind: keyof typeof CLUSTER_DIALOGS | "standalone";
  nodeId: string;
  networkKey: string;
  view: ClusterView;
  onClose: () => void;
  onChanged: () => void;
}) {
  const node = rest.view.nodes.find((one) => one.id === nodeId);
  if (!node) return null;
  if (kind === "standalone") return <StandaloneDialog node={node} {...rest} />;
  const Open = CLUSTER_DIALOGS[kind];
  return <Open node={node} {...rest} />;
}
