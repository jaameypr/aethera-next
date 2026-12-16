"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { CopyableField } from "@/components/ui/copyable-field";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { UninstallCommands } from "@/components/networks/node-commands";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import { CloudnetResidue } from "./cloudnet-residue";

interface Left {
  servers: number;
  backups: number;
  /** Copies restores put on the node that the panel did not see removed (GET only). */
  restoreCopies?: { location: string; size: number; serverName: string | null; createdAt: string }[];
}

interface Removed extends Left {
  uninstall: string | null;
  purge: string | null;
}

/**
 * Removing a node: what is still on it, the choice to leave that data
 * there, and once removed the commands that uninstall its runner.
 */
export function NodeRemoveDialog({
  node,
  onClose,
}: {
  node: {
    id: string;
    name: string;
    role?: "servers" | "cloudnet";
    state?: string;
    online?: boolean;
    /** It runs on the panel's own machine (#64). */
    local?: object | null;
  } | null;
  onClose: (changed: boolean) => void;
}) {
  const { t } = useLocale();
  const [left, setLeft] = useState<Left | null>(null);
  const [leaveData, setLeaveData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState<Removed | null>(null);
  const [failed, setFailed] = useState(false);
  // The ports are being closed: removing the node meanwhile would make the later closes fail unseen.
  const [closingPorts, setClosingPorts] = useState(false);

  const nodeId = node?.id;
  useEffect(() => {
    setLeft(null);
    setLeaveData(false);
    setRemoved(null);
    setFailed(false);
    if (!nodeId) return;
    let live = true;
    fetch(`/api/nodes/${nodeId}/remove`)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as Left;
        if (live) setLeft(body);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [nodeId]);

  const close = () => onClose(!!removed);
  const holds = !!left && (left.servers > 0 || left.backups > 0);

  const remove = async () => {
    if (!node) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/nodes/${node.id}/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leaveData }),
      });
      const body = (await res.json().catch(() => null)) as (Removed & { error?: string; code?: string }) | null;
      if (body?.code === "NODE_IN_CLUSTER") throw new Error(t("networkCluster.errors.nodeInCluster"));
      if (!res.ok || !body) throw new Error(body?.error ?? String(res.status));
      toast.success(t("admin.nodes.removal.removedToast", { name: node.name }));
      setRemoved(body);
    } catch (err) {
      toast.error(t("admin.nodes.errors.remove"), { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!node} onOpenChange={(next) => !next && close()}>
      <DialogContent>
        {removed ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("admin.nodes.removal.removedTitle", { name: node?.name ?? "" })}</DialogTitle>
              <DialogDescription>
                {node?.role === "cloudnet"
                  ? t("networkUpdates.uninstall.desc")
                  : t("admin.nodes.removal.uninstallDesc")}
              </DialogDescription>
            </DialogHeader>
            {node?.role === "cloudnet" ? (
              <UninstallCommands commands={{ keep: removed.uninstall, purge: removed.purge }} />
            ) : removed.uninstall && removed.purge ? (
              <div className="space-y-3">
                <CopyableField value={removed.uninstall} label={t("admin.nodes.removal.uninstall")} />
                <CopyableField value={removed.purge} label={t("admin.nodes.removal.purge")} />
                <p className="text-xs text-muted-foreground">{t("admin.nodes.removal.purgeHint")}</p>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t("admin.nodes.removal.noCommand")}</p>
            )}
            <DialogFooter>
              <Button onClick={close}>{t("admin.nodes.close")}</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("admin.nodes.removal.title", { name: node?.name ?? "" })}</DialogTitle>
              <DialogDescription>{t("admin.nodes.removal.desc")}</DialogDescription>
            </DialogHeader>
            {!left && !failed && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("admin.nodes.removal.checking")}
              </p>
            )}
            {failed && <p className="text-sm text-destructive">{t("admin.nodes.errors.load")}</p>}
            {node?.local && <p className="text-sm text-muted-foreground">{t("nodes.local.leaves")}</p>}
            {node?.role === "cloudnet" && !node.local && node.state !== "pending" && (
              <CloudnetResidue node={node} onClosingChange={setClosingPorts} />
            )}
            {holds && (
              <div className="space-y-3 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm">
                <p className="flex items-start gap-2 text-foreground">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <span>
                    {node?.role === "cloudnet"
                      ? t("networkBackups.leaving", { count: left?.backups ?? 0 })
                      : t("admin.nodes.removal.left", {
                          servers: String(left?.servers ?? 0),
                          backups: String(left?.backups ?? 0),
                        })}
                  </span>
                </p>
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="node-remove-leave-data"
                    checked={leaveData}
                    onCheckedChange={(v) => setLeaveData(v === true)}
                  />
                  <Label htmlFor="node-remove-leave-data" className="text-sm font-normal leading-snug">
                    {t(node?.role === "cloudnet" ? "networkBackups.leave" : "admin.nodes.removal.leaveData")}
                  </Label>
                </div>
              </div>
            )}
            {!!left?.restoreCopies?.length && (
              <div className="space-y-2 rounded-md border border-border px-3 py-2 text-sm" data-testid="node-restore-copies">
                <p className="text-foreground">{t("admin.nodes.removal.restoreCopies", { count: left.restoreCopies.length })}</p>
                <ul className="space-y-1 text-xs">
                  {left.restoreCopies.map((copy) => (
                    <li key={copy.location} className="flex flex-wrap items-baseline gap-x-1.5">
                      <code className="break-all font-mono text-foreground">{copy.location}</code>
                      <span className="text-muted-foreground">
                        {formatBytes(copy.size, 1)}
                        {copy.serverName ? ` · ${t("admin.nodes.removal.restoreCopyFor", { server: copy.serverName })}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                {t("admin.nodes.cancel")}
              </Button>
              <Button
                variant="destructive"
                disabled={busy || closingPorts || !left || (holds && !leaveData)}
                onClick={() => void remove()}
              >
                {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Trash2 className="mr-1 h-4 w-4" />}
                {t("admin.nodes.removal.action")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
