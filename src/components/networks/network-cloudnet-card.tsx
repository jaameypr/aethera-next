"use client";

import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, ArrowUpCircle, Check, Circle, Loader2, Package } from "lucide-react";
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
import { StatusBadge } from "@/components/ui/status-badge";
import { useLocale } from "@/context/locale-context";
import { cloudnetUpdateOnNode } from "@/lib/constants/nodes";
import { networkErrorText } from "./error-text";
import { NodeCommand } from "./node-commands";

type NodeUpdateState = "waiting" | "running" | "done" | "failed" | "skipped";

/** The network's CloudNet as GET nodes says it (lib/networks/cloudnet-update.ts, NetworkCloudnetView). */
export interface CloudnetView {
  version: string | null;
  state: "current" | "available" | "needed" | "too-new" | "unknown";
  supported: string[];
  block: { code: string; node: string | null } | null;
  update: {
    to: string;
    from: string | null;
    at: string;
    state: "running" | "done" | "failed";
    nodes: {
      name: string;
      state: NodeUpdateState;
      step: "backup" | "download" | "stop" | "start" | "back" | null;
      error: string | null;
      back: boolean | null;
      missing: string[];
      unread?: boolean;
    }[];
  } | null;
}

const STATE_KEYS: Record<CloudnetView["state"], string> = {
  current: "current",
  available: "available",
  needed: "needed",
  "too-new": "tooNew",
  unknown: "unknown",
};
const STATE_BADGES: Record<CloudnetView["state"], "enabled" | "default" | "stopped" | "disabled"> = {
  current: "enabled",
  available: "default",
  needed: "stopped",
  "too-new": "stopped",
  unknown: "disabled",
};

/** What the line of a node says: a backup in its way before all else, and a step only of one at work. */
function nodeText({ state, step }: { state: NodeUpdateState; step: string | null }): string {
  if (step === "backup" && state === "skipped") return "leftForBackup";
  if (step === "backup" && (state === "waiting" || state === "running")) return "backup";
  return state === "running" && step ? step : state;
}

function NodeMark({ state }: { state: NodeUpdateState }) {
  if (state === "running") return <Loader2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-info motion-safe:animate-spin" />;
  if (state === "done") return <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-success" />;
  if (state === "failed") return <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />;
  return <Circle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />;
}

/**
 * The network's CloudNet (#65): its version and whether this panel supports
 * it, the update of it on all nodes with a warning before, how far that is,
 * and how the last one ended. Only who may manage nodes (`canManage`) gets
 * the button and what a node said of a failure; the server decides again.
 */
export function NetworkCloudnetCard({
  networkKey,
  cloudnet,
  canManage,
  onStarted,
}: {
  networkKey: string;
  cloudnet: CloudnetView;
  canManage: boolean;
  onStarted: () => void;
}) {
  const { t } = useLocale();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { update, block } = cloudnet;
  const newest = cloudnet.supported[0];
  const behind = cloudnet.state === "available" || cloudnet.state === "needed";
  const running = update?.state === "running";
  const why = block ? networkErrorText({ code: block.code }, t, t("networkUpdates.errors.update")) : null;
  const reason = why && block?.node ? `${why.replace(/\.$/, "")} (${block.node}).` : why;

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}/cloudnet-update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: newest }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        setError(networkErrorText(body, t, t("networkUpdates.errors.update")));
        return;
      }
      toast.success(t("networkUpdates.cloudnet.started"));
      setAsking(false);
      onStarted();
    } catch {
      setError(t("networkUpdates.errors.update"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card data-testid="network-cloudnet">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground ring-2 ring-border">
            <Package aria-hidden className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1 basis-52">
            <div className="flex flex-wrap items-center gap-2">
              <p className="min-w-0 max-w-full truncate font-medium">
                {cloudnet.version
                  ? t("networkUpdates.cloudnet.title", { version: cloudnet.version })
                  : t("networkUpdates.cloudnet.titleUnknown")}
              </p>
              {!running && (
                <StatusBadge variant={STATE_BADGES[cloudnet.state]} hideDot>
                  {t(`networkUpdates.cloudnet.state.${STATE_KEYS[cloudnet.state]}`)}
                </StatusBadge>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              {t("networkUpdates.cloudnet.supports", { versions: cloudnet.supported.join(", ") })}
            </p>
          </div>
          {canManage && behind && !running && (
            <Button
              size="sm"
              className="ml-auto shadow-z1"
              disabled={!!block}
              aria-describedby={reason ? "cloudnet-update-blocked" : undefined}
              onClick={() => {
                setError(null);
                setAsking(true);
              }}
            >
              <ArrowUpCircle className="mr-2 h-4 w-4" />
              {t("networkUpdates.cloudnet.update")}
            </Button>
          )}
        </div>

        {cloudnet.state === "needed" && !running && (
          <p className="text-sm text-warning">{t("networkUpdates.cloudnet.neededHint")}</p>
        )}
        {cloudnet.state === "too-new" && !running && (
          <p className="text-sm text-warning">{t("networkUpdates.cloudnet.tooNewHint")}</p>
        )}
        {canManage && behind && !running && reason && (
          <p id="cloudnet-update-blocked" className="text-sm text-muted-foreground">
            {t("networkUpdates.cloudnet.blocked", { reason })}
          </p>
        )}

        {update && <UpdateProgress update={update} canManage={canManage} />}
      </CardContent>

      {canManage && (
        <Dialog open={asking} onOpenChange={(next) => !next && !busy && setAsking(false)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("networkUpdates.cloudnet.dialog.title", { version: newest })}</DialogTitle>
              <DialogDescription>{t("networkUpdates.cloudnet.dialog.desc")}</DialogDescription>
            </DialogHeader>
            <div className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm">
              <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
              <div className="space-y-1 text-foreground">
                <p className="font-medium">{t("networkUpdates.cloudnet.dialog.down")}</p>
                <p>{t("networkUpdates.cloudnet.dialog.long")}</p>
              </div>
            </div>
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              <li>{t("networkUpdates.cloudnet.dialog.tasks")}</li>
              <li>{t("networkUpdates.cloudnet.dialog.lost")}</li>
              <li>{t("networkUpdates.cloudnet.dialog.stays")}</li>
              <li>{t("networkUpdates.cloudnet.dialog.back")}</li>
              <li>{t("networkUpdates.cloudnet.dialog.backup")}</li>
            </ul>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setAsking(false)}>
                {t("networkUpdates.cloudnet.dialog.cancel")}
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void start()}>
                {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ArrowUpCircle className="mr-1 h-4 w-4" />}
                {t("networkUpdates.cloudnet.dialog.confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Card>
  );
}

/** An update under way, or the last one's end: each node with what it does or why it failed. */
function UpdateProgress({ update, canManage }: { update: NonNullable<CloudnetView["update"]>; canManage: boolean }) {
  const { t } = useLocale();
  const failed = update.state === "failed";
  return (
    <div role="status" aria-live="polite" className="space-y-2 border-t border-border pt-3 text-sm">
      <p className={failed ? "font-medium text-destructive" : "font-medium"}>
        {t(`networkUpdates.cloudnet.${update.state}`, { version: update.to })}
      </p>
      <ul className="space-y-2">
        {update.nodes.map((node) => (
          <li key={node.name} className="flex items-start gap-2">
            <NodeMark state={node.state} />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-words">
                <span className="font-medium">{node.name}</span>{" "}
                <span className="text-muted-foreground">
                  {t(`networkUpdates.cloudnet.node.${nodeText(node)}`)}
                </span>
              </p>
              {node.error && <p className="break-words text-destructive">{node.error}</p>}
              {node.state === "failed" && node.back !== null && (
                <p className={node.back ? "text-muted-foreground" : "font-medium text-destructive"}>
                  {t(`networkUpdates.cloudnet.${node.back ? "stillBefore" : "notBack"}`)}
                </p>
              )}
              {node.missing.length > 0 && (
                <p className="break-words text-warning">
                  {t("networkUpdates.cloudnet.missing", { names: node.missing.join(", ") })}
                </p>
              )}
              {node.unread && <p className="break-words text-warning">{t("networkUpdates.cloudnet.unread")}</p>}
            </div>
          </li>
        ))}
      </ul>
      {failed && canManage && (
        <NodeCommand label={t("networkUpdates.cloudnet.byHand")} command={cloudnetUpdateOnNode(update.to)} />
      )}
    </div>
  );
}
