"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { portFailureText, type PortListView } from "./node-ports-dialog";

type Opened = PortListView["opened"];

/**
 * What stays on a CloudNet node's machine when the panel lets the node go
 * (revoke, remove): CloudNet keeps running, and the ports opened from the
 * panel stay open in its firewall, where the panel cannot close them any
 * more. While the node is active and online, those ports are listed here
 * and can be closed first.
 */
export function CloudnetResidue({
  node,
  portsUrl,
}: {
  node: { id: string; state?: string; online?: boolean };
  /** Where the node's ports are asked and closed; the admin route of the node by default. */
  portsUrl?: string;
}) {
  const { t } = useLocale();
  const url = portsUrl ?? `/api/nodes/${node.id}/ports`;
  const canAsk = node.state === "active" && node.online === true;
  const [opened, setOpened] = useState<Opened | null>(null);
  const [loading, setLoading] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(url);
      const body = (await res.json().catch(() => ({}))) as PortListView & { error?: string; code?: string };
      if (!res.ok) {
        setError(portFailureText(body, t, t("admin.nodes.residue.loadFailed")));
        return;
      }
      setOpened(body.opened);
    } catch {
      setError(t("admin.nodes.residue.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [url, t]);

  useEffect(() => {
    setOpened(null);
    setError(null);
    if (canAsk) void load();
  }, [canAsk, load]);

  /** Closes each port opened from the panel, one after the other, then reads the list again. */
  const closeAll = async () => {
    if (!opened) return;
    setClosing(true);
    setError(null);
    const failed: string[] = [];
    for (const p of opened) {
      const key = `${p.port}/${p.proto}`;
      try {
        const res = await fetch(url, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ port: p.port, proto: p.proto }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string; outcome?: "unknown" };
          failed.push(
            t("admin.nodes.residue.closeFailed", {
              port: key,
              reason: portFailureText(body, t, t("admin.nodes.ports.errors.change")),
            }),
          );
        }
      } catch {
        failed.push(t("admin.nodes.residue.closeFailed", { port: key, reason: t("admin.nodes.ports.errors.change") }));
      }
    }
    if (failed.length) setError(failed.join(" "));
    else toast.success(t("admin.nodes.residue.closed"));
    await load();
    setClosing(false);
  };

  return (
    <div className="space-y-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-foreground">
      <p className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <span>{t("admin.nodes.residue.text")}</span>
      </p>
      {node.state === "active" && !node.online && (
        <p className="text-muted-foreground">{t("admin.nodes.residue.offline")}</p>
      )}
      {canAsk && loading && !opened && (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("admin.nodes.residue.loading")}
        </p>
      )}
      {opened && opened.length === 0 && <p className="text-muted-foreground">{t("admin.nodes.residue.none")}</p>}
      {opened && opened.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {t("admin.nodes.residue.opened", { ports: opened.map((p) => `${p.port}/${p.proto}`).join(", ") })}
          </span>
          <Button type="button" variant="outline" size="sm" disabled={closing} onClick={() => void closeAll()}>
            {closing ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <X className="mr-1 h-4 w-4" />}
            {t("admin.nodes.residue.closeFirst")}
          </Button>
        </div>
      )}
      {error && <p className="text-destructive">{error}</p>}
    </div>
  );
}
