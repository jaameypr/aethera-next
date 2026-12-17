"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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
  onClosingChange,
}: {
  node: { id: string; state?: string; online?: boolean };
  /** Where the node's ports are asked and closed; the admin route of the node by default. */
  portsUrl?: string;
  /** Says when the ports are being closed, so the dialog around can keep its confirm button off meanwhile. */
  onClosingChange?: (closing: boolean) => void;
}) {
  const { t } = useLocale();
  const url = portsUrl ?? `/api/nodes/${node.id}/ports`;
  const canAsk = node.state === "active" && node.online === true;
  const [opened, setOpened] = useState<Opened | null>(null);
  const [loading, setLoading] = useState(false);
  const [closing, setClosing] = useState(false);
  /** Why a port was not closed (kept as it is when the list is read again). */
  const [error, setError] = useState<string | null>(null);
  /** Why the list could not be read; with a retry. */
  const [readError, setReadError] = useState<string | null>(null);
  // Ends with the component: a read still in the node's line would count toward its cap.
  const life = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const signal = life.current?.signal;
    setLoading(true);
    setReadError(null);
    try {
      const res = await fetch(url, { signal });
      const body = (await res.json().catch(() => ({}))) as PortListView & { error?: string; code?: string };
      if (signal?.aborted) return;
      if (!res.ok) {
        setReadError(portFailureText(body, t, t("admin.nodes.residue.loadFailed")));
        return;
      }
      setOpened(body.opened);
    } catch {
      if (!signal?.aborted) setReadError(t("admin.nodes.residue.loadFailed"));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [url, t]);

  useEffect(() => {
    setOpened(null);
    setError(null);
    setReadError(null);
    if (!canAsk) return;
    const controller = new AbortController();
    life.current = controller;
    void load();
    return () => controller.abort();
  }, [canAsk, load]);

  // Kept in a ref so that a parent's new function each render does not restart the effect.
  const told = useRef(onClosingChange);
  useEffect(() => {
    told.current = onClosingChange;
  });
  useEffect(() => {
    told.current?.(closing);
  }, [closing]);
  useEffect(() => () => told.current?.(false), []);

  /** Closes each port opened from the panel, one after the other, then reads the list again. */
  const closeAll = async () => {
    if (!opened) return;
    setClosing(true);
    setError(null);
    const failed: string[] = [];
    const signal = life.current?.signal;
    // What the node said last: each answer to a close is the list as it is then.
    let latest: Opened = opened;
    for (const p of opened) {
      // The dialog went away: the rest is not closed unseen.
      if (signal?.aborted) {
        setClosing(false);
        return;
      }
      const key = `${p.port}/${p.proto}`;
      try {
        const res = await fetch(url, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ port: p.port, proto: p.proto }),
        });
        const body = (await res.json().catch(() => ({}))) as Partial<PortListView> & {
          error?: string;
          code?: string;
          outcome?: "unknown";
          ports?: PortListView | null;
        };
        if (res.ok) {
          if (Array.isArray(body.opened)) latest = body.opened;
          else latest = latest.filter((o) => o.port !== p.port || o.proto !== p.proto);
        } else {
          if (body.outcome === "unknown" && body.ports && Array.isArray(body.ports.opened)) latest = body.ports.opened;
          failed.push(
            body.outcome === "unknown"
              ? t("admin.nodes.residue.closeUnknown", { port: key })
              : t("admin.nodes.residue.closeFailed", {
                  port: key,
                  reason: portFailureText(body, t, t("admin.nodes.ports.errors.change")),
                }),
          );
        }
      } catch {
        failed.push(t("admin.nodes.residue.closeFailed", { port: key, reason: t("admin.nodes.ports.errors.change") }));
      }
    }
    if (signal?.aborted) {
      setClosing(false);
      return;
    }
    setOpened(latest);
    if (failed.length) setError(failed.join(" "));
    else toast.success(t("admin.nodes.residue.closed"));
    setClosing(false);
    // Read again for the truth; a failed read leaves the list and the messages as they are.
    await load();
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
      {readError && (
        <div className="flex flex-wrap items-center gap-2 text-destructive">
          <span>{readError}</span>
          <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
            {loading && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("admin.nodes.ports.retry")}
          </Button>
        </div>
      )}
    </div>
  );
}
