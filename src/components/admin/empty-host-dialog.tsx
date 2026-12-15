"use client";

import { useState } from "react";
import { toast } from "sonner";
import { ArrowRightLeft, Info, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import type { EmptyRequest } from "@/lib/moves/types";
import { LOCAL_HOST, readError, toastError } from "@/components/servers/move/move-text";
import { TargetHosts, type TargetHost } from "@/components/servers/move/target-hosts";
import type { LocalHostView, NodeView } from "./nodes-panel";

/** The host to empty: "local" or a node's id, and its name (null: the panel's own machine). */
export interface EmptySource {
  id: string;
  name: string | null;
}

/**
 * Admin → Nodes → "Empty this host": every server of the host goes to one
 * target, one after another. The target is one of the other hosts that are
 * active; one that is offline cannot be chosen.
 */
export function EmptyHostDialog({
  source,
  local,
  nodes,
  onClose,
}: {
  source: EmptySource | null;
  local: LocalHostView;
  nodes: NodeView[];
  onClose: (started: boolean) => void;
}) {
  const { t } = useLocale();
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** An earlier run of this host waits for its confirmation: no new one until then. */
  const [unconfirmed, setUnconfirmed] = useState(false);

  // The next host emptied starts with no target chosen.
  const close = (started: boolean) => {
    setTarget(null);
    setBusy(false);
    setUnconfirmed(false);
    onClose(started);
  };

  const sourceName = source?.name ?? t("admin.nodes.localName");
  const targets: TargetHost[] = [
    // Switched off, this machine takes no servers.
    ...(local.switchedOff ? [] : [{ id: LOCAL_HOST, name: null, online: true, capacity: local.capacity }]),
    ...nodes
      .filter((n) => n.state === "active")
      .map((n) => ({ id: n.id, name: n.name, online: n.online, address: n.address ?? null, capacity: n.capacity })),
  ].filter((h) => h.id !== source?.id);
  const chosen = targets.find((h) => h.id === target && (h.online || h.id === LOCAL_HOST)) ?? null;
  const chosenName = chosen ? (chosen.name ?? t("admin.nodes.localName")) : "";

  const start = async () => {
    if (!source || !chosen) return;
    setBusy(true);
    try {
      const body: EmptyRequest = { to: chosen.id };
      const res = await fetch(`/api/nodes/${source.id}/empty`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const refused = await readError(res);
        toastError(refused, t, "admin.nodes.empty.startFailed");
        // Said in the dialog too: another target does not help, the earlier run's confirmation does.
        setUnconfirmed(refused.code === "EMPTY_UNCONFIRMED");
        setBusy(false);
        return;
      }
      toast.success(t("admin.nodes.empty.started", { from: sourceName, to: chosenName }));
      close(true);
    } catch {
      toast.error(t("admin.nodes.empty.startFailed"));
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!source} onOpenChange={(next) => !next && !busy && close(false)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("admin.nodes.empty.title", { name: sourceName })}</DialogTitle>
          <DialogDescription>{t("admin.nodes.empty.desc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label>{t("admin.nodes.empty.target")}</Label>
            {targets.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("admin.nodes.empty.noTargets")}</p>
            ) : (
              <div className="max-h-72 overflow-y-auto">
                <TargetHosts
                  hosts={targets}
                  value={target}
                  onChange={setTarget}
                  label={t("admin.nodes.empty.target")}
                  disabled={busy}
                />
              </div>
            )}
          </div>
          <div className="flex items-start gap-2 rounded-md border border-info/30 bg-info-muted px-3 py-2 text-sm text-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
            <span>{t("admin.nodes.empty.notice")}</span>
          </div>
          {unconfirmed && (
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-sm text-foreground"
            >
              {t("servers.move.errors.EMPTY_UNCONFIRMED")}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)} disabled={busy}>
            {t("admin.nodes.cancel")}
          </Button>
          <Button onClick={() => void start()} disabled={!chosen || busy}>
            {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ArrowRightLeft className="mr-1 h-4 w-4" />}
            {chosen
              ? t("admin.nodes.empty.startTo", { to: chosenName })
              : t("admin.nodes.empty.start")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
