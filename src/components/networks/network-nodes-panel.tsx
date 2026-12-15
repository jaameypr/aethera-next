"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, DoorOpen, Loader2, Plus, RefreshCw, ServerCog, ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusBadge } from "@/components/ui/status-badge";
import { CloudnetResidue } from "@/components/admin/cloudnet-residue";
import { NodePortsDialog } from "@/components/admin/node-ports-dialog";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import { AddNetworkNodeDialog } from "./add-network-node-dialog";
import { networkErrorText } from "./error-text";
import { SetupProblemText } from "./install-command";
import type { CloudnetSetupView } from "./network-wizard";

interface NetworkNodeView {
  id: string;
  name: string;
  state: "pending" | "active" | "revoked" | "removed";
  online: boolean;
  cloudnetVersion: string | null;
}

interface NodesAnswer {
  nodes: NetworkNodeView[];
  canManage: boolean;
  setup: CloudnetSetupView;
}

/**
 * The Nodes tab (#57): the network's CloudNet nodes, with their state and
 * CloudNet version. Who also holds the global nodes.manage (`canManage`,
 * from the server) can add a node here, revoke one, and open or close its
 * ports; for everyone else those controls are not drawn. The server decides
 * on every call all the same.
 */
export function NetworkNodesPanel({ networkKey }: { networkKey: string }) {
  const { t } = useLocale();
  const [data, setData] = useState<NodesAnswer | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<NetworkNodeView | null>(null);
  const [armed, setArmed] = useState(false);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [portsOf, setPortsOf] = useState<NetworkNodeView | null>(null);
  const mounted = useRef(true);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await fetch(`/api/networks/${networkKey}/nodes`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as NodesAnswer;
        if (!mounted.current) return;
        setData(body);
        setFailed(false);
      } catch {
        if (mounted.current && !quiet) setFailed(true);
      } finally {
        if (mounted.current && !quiet) setLoading(false);
      }
    },
    [networkKey],
  );

  useEffect(() => {
    mounted.current = true;
    void load();
    const timer = setInterval(() => void load(true), 15_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load]);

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
        setRevokeError(networkErrorText(body, t, t("networks.nodes.errors.revoke")));
        return;
      }
      toast.success(t("networks.nodes.revokedToast", { name: revoking.name }));
      closeRevoke();
      await load(true);
    } catch {
      setRevokeError(t("networks.nodes.errors.revoke"));
    } finally {
      setRevokeBusy(false);
    }
  };

  const canManage = data?.canManage === true;
  const setup = data?.setup;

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
            <Button size="sm" className="shadow-z1" disabled={!setup?.ready} onClick={() => setAdding(true)}>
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

      {data && data.nodes.length === 0 && (
        <EmptyState
          icon={<ServerCog className="h-6 w-6" />}
          title={t("networks.nodes.none")}
          description={canManage ? t("networks.nodes.noneHint") : t("networks.nodes.noneHintNoManage")}
          className="py-10"
        />
      )}

      <div className="space-y-2">
        {data?.nodes.map((node) => (
          <Card key={node.id} data-testid="network-node-row" className={cn(node.state === "revoked" && "opacity-60")}>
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
                  {node.state === "revoked" ? (
                    <StatusBadge variant="stopped">{t("networks.nodes.revoked")}</StatusBadge>
                  ) : node.state === "pending" ? (
                    <StatusBadge variant="default">{t("networks.nodes.pending")}</StatusBadge>
                  ) : node.online ? (
                    <StatusBadge variant="running">{t("networks.nodes.online")}</StatusBadge>
                  ) : (
                    <StatusBadge variant="disabled">{t("networks.nodes.offline")}</StatusBadge>
                  )}
                </div>
                {node.cloudnetVersion && (
                  <p className="text-sm text-muted-foreground">
                    {t("networks.nodes.version", { version: node.cloudnetVersion })}
                  </p>
                )}
              </div>
              {canManage && node.state === "active" && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`${t("networks.nodes.ports")} ${node.name}`}
                  disabled={!node.online}
                  onClick={() => setPortsOf(node)}
                >
                  <DoorOpen className="mr-1 h-4 w-4" />
                  {t("networks.nodes.ports")}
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
                  <ShieldOff className="mr-1 h-4 w-4" />
                  {t("networks.nodes.revoke")}
                </Button>
              )}
            </CardContent>
          </Card>
        ))}
      </div>

      {canManage && (
        <>
          <AddNetworkNodeDialog
            networkKey={networkKey}
            open={adding}
            onClose={(changed) => {
              setAdding(false);
              if (changed) void load(true);
            }}
          />

          <NodePortsDialog
            node={portsOf}
            portsUrl={portsOf ? `/api/networks/${networkKey}/nodes/${portsOf.id}/ports` : undefined}
            onClose={() => setPortsOf(null)}
          />

          <Dialog open={!!revoking} onOpenChange={(next) => !next && closeRevoke()}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("networks.nodes.revokeTitle", { name: revoking?.name ?? "" })}</DialogTitle>
                <DialogDescription>{t("networks.nodes.revokeDesc")}</DialogDescription>
              </DialogHeader>
              {revoking && (
                <CloudnetResidue
                  node={revoking}
                  portsUrl={`/api/networks/${networkKey}/nodes/${revoking.id}/ports`}
                />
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
                  {revokeBusy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ShieldOff className="mr-1 h-4 w-4" />}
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
