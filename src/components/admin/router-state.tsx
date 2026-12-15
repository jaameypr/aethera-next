"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLocale } from "@/context/locale-context";
import type { routerView } from "@/lib/routing/routing.service";
import type { RoutingState } from "@/host/types";
import { routingErrorText } from "./routing-fields";

type View = Awaited<ReturnType<typeof routerView>>;

/** A host's router: one line for its state, its log lines when it keeps restarting, and "Restart router". */
export function RouterState({ hostId, hostName, view }: { hostId: string; hostName: string; view: View }) {
  const { t } = useLocale();
  // The restart's answer, with the view it came after: it holds only until a newer view arrives.
  const [restartedAt, setRestartedAt] = useState<{ state: RoutingState; view: View } | null>(null);
  const restarted = restartedAt && restartedAt.view === view ? restartedAt.state : null;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showLog, setShowLog] = useState(true);

  if (view.routing === "off") return null;
  if (view.routing === "needs-update") {
    return <p className="text-xs text-muted-foreground">{t("admin.nodes.routing.needsUpdate")}</p>;
  }

  const state = restarted ?? view.state;
  const online = view.online;
  let line: string;
  if (!online && !restarted) line = t("admin.nodes.router.unknown");
  else if (!state) line = t("admin.nodes.router.noAnswer");
  else if (state.router === "running") {
    line = t("admin.nodes.router.running", { count: String(state.routes.filter((r) => r.live).length) });
  } else if (state.router === "waiting-port") {
    // Docker's own words (if any) are folded out below, not set into the sentence.
    line = t("admin.nodes.router.waitingPort", { by: t("admin.nodes.router.anotherProgram") });
  } else if (state.router === "restarting") line = t("admin.nodes.router.restarting");
  else line = t("admin.nodes.router.notRunning");

  const restart = async () => {
    setBusy(true);
    try {
      const res = await fetch(hostId === "local" ? "/api/admin/routing/restart" : `/api/nodes/${hostId}/router/restart`, {
        method: "POST",
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string; state?: RoutingState };
      if (!res.ok) throw new Error(routingErrorText(t, body, t("admin.nodes.errors.save")));
      if (body.state) setRestartedAt({ state: body.state, view });
      toast.success(t("admin.nodes.router.restarted"));
      setAsking(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("admin.nodes.errors.save"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-testid="router-state">
      <div className="flex flex-wrap items-center gap-2">
        {state?.router === "restarting" && state.detail ? (
          <button type="button" className="underline" onClick={() => setShowLog((open) => !open)}>
            {line}
          </button>
        ) : (
          <span>{line}</span>
        )}
        {state?.current === false && state.router === "running" && (
          // Only a router this host leaves to another one comes with a reason.
          <span>{t(state.detail ? "admin.nodes.router.otherHost" : "admin.nodes.router.updateReady")}</span>
        )}
        {online && (
          <Button type="button" variant="outline" size="sm" className="h-7" onClick={() => setAsking(true)}>
            {t("admin.nodes.router.restart")}
          </Button>
        )}
      </div>
      {(state?.router === "waiting-port" || (state?.router === "running" && state.current === false)) && state.detail && (
        <details>
          <summary className="cursor-pointer">{t("admin.nodes.router.details")}</summary>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded border border-border p-2 font-mono">
            {state.detail}
          </pre>
        </details>
      )}
      {showLog && state?.router === "restarting" && state.detail && (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded border border-border p-2 font-mono">
          {state.detail}
        </pre>
      )}
      <Dialog open={asking} onOpenChange={(next) => !next && !busy && setAsking(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("admin.nodes.router.restart")}</DialogTitle>
            <DialogDescription>{t("admin.nodes.router.restartConfirm", { host: hostName })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setAsking(false)}>
              {t("admin.nodes.cancel")}
            </Button>
            <Button disabled={busy} onClick={() => void restart()}>
              {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t("admin.nodes.router.restart")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
