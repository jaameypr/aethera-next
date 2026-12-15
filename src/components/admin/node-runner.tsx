"use client";

import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, ArrowUpCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyableField } from "@/components/ui/copyable-field";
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
import type { TFunction } from "@/lib/i18n/index";

/** Whether the panel serves a node's runner (design 6.13), as the list says it. */
export type RunnerSupportView = "current" | "update" | "newer" | "too-old" | "too-new";

/** What of a node the runner's state is told from. */
export interface RunnerNode {
  id: string;
  name: string;
  state: "pending" | "active" | "revoked" | "removed";
  connected?: boolean;
  runnerSupport?: RunnerSupportView | null;
  updatesItself?: boolean;
  update?: { state: "running" | "failed"; at: string; error: string | null } | null;
}

/** A runner of the release before, or older: it is updated to the panel's. */
export function needsUpdate(node: RunnerNode): boolean {
  return node.state === "active" && (node.runnerSupport === "update" || node.runnerSupport === "too-old");
}

/** Whether the panel can order the update now (else it waits, or is done by hand on the node). */
export function canUpdateFromHere(node: RunnerNode): boolean {
  return needsUpdate(node) && !!node.updatesItself && !!node.connected && node.update?.state !== "running";
}

/** The badge next to a node's state: an update going on, or what its runner needs. */
export function RunnerBadge({ node, t }: { node: RunnerNode; t: TFunction }) {
  if (node.state !== "active") return null;
  if (node.update?.state === "running") {
    return (
      <StatusBadge variant="default" hideDot>
        <Loader2 className="h-3 w-3 animate-spin" />
        {t("admin.nodes.runner.updating")}
      </StatusBadge>
    );
  }
  if (node.runnerSupport === "too-old") {
    return <StatusBadge variant="stopped">{t("admin.nodes.runner.tooOld")}</StatusBadge>;
  }
  if (node.runnerSupport === "too-new") {
    return <StatusBadge variant="stopped">{t("admin.nodes.runner.tooNew")}</StatusBadge>;
  }
  if (node.runnerSupport === "newer") {
    return <StatusBadge variant="default">{t("admin.nodes.runner.tooNew")}</StatusBadge>;
  }
  if (node.runnerSupport === "update") {
    return <StatusBadge variant="default">{t("admin.nodes.runner.available")}</StatusBadge>;
  }
  return null;
}

/**
 * The line under a node that says what its runner needs, and why; after a
 * failed update with the command that does it on the node (`byHand`), if any.
 */
export function RunnerNote({ node, byHand = null, t }: { node: RunnerNode; byHand?: string | null; t: TFunction }) {
  if (node.state !== "active") return null;
  const failed = node.update?.state === "failed";
  const hint =
    node.runnerSupport === "too-old"
      ? t("admin.nodes.runner.tooOldHint")
      : node.runnerSupport === "too-new"
        ? t("admin.nodes.runner.tooNewHint")
        : node.runnerSupport === "newer"
          ? t("admin.nodes.runner.newerHint")
          : null;
  if (!failed && !hint) return null;
  return (
    <div className="mt-1 space-y-1 text-xs">
      {failed && (
        <p className="flex items-start gap-1 text-destructive" data-testid="node-update-failed">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            {node.update?.error
              ? t("admin.nodes.runner.failed", { error: node.update.error })
              : t("admin.nodes.runner.failedNoReason")}
          </span>
        </p>
      )}
      {failed && byHand && (
        <>
          <p className="text-muted-foreground">{t("admin.nodes.runner.failedByHand")}</p>
          <CopyableField value={byHand} />
        </>
      )}
      {hint && <p className="text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * The update button of a node's row: orders the update, or shows the
 * command that updates a runner from before by hand.
 */
export function RunnerUpdateButton({
  node,
  updateCommand,
  onStarted,
  updateUrl = `/api/nodes/${node.id}/update`,
  errorText,
  label,
}: {
  node: RunnerNode;
  updateCommand: string | null;
  onStarted: () => void;
  /** Where the update is ordered; a network's Nodes tab has its own route. */
  updateUrl?: string;
  /** The text of a refusal, for a route whose codes have texts; else the API's own. */
  errorText?: (body: Record<string, unknown>) => string;
  /** The button's text, where "Update" alone would not say of what. */
  label?: string;
}) {
  const { t } = useLocale();
  const text = label ?? t("admin.nodes.runner.update");
  const [busy, setBusy] = useState(false);
  const [byHand, setByHand] = useState(false);
  if (!needsUpdate(node)) return null;

  const start = async () => {
    if (!node.updatesItself) {
      setByHand(true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(updateUrl, { method: "POST" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        throw new Error(errorText ? errorText(body) : typeof body.error === "string" ? body.error : String(res.status));
      }
      toast.success(t("admin.nodes.runner.started", { name: node.name }));
      onStarted();
    } catch (err) {
      toast.error(t("admin.nodes.errors.update"), { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`${text} ${node.name}`}
        disabled={busy || node.update?.state === "running" || (!!node.updatesItself && !node.connected)}
        onClick={() => void start()}
      >
        {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ArrowUpCircle className="mr-1 h-4 w-4" />}
        {text}
      </Button>
      <Dialog open={byHand} onOpenChange={(next) => !next && setByHand(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("admin.nodes.runner.byHandTitle", { name: node.name })}</DialogTitle>
            <DialogDescription>{t("admin.nodes.runner.byHandDesc")}</DialogDescription>
          </DialogHeader>
          {updateCommand ? (
            <CopyableField value={updateCommand} />
          ) : (
            <p className="text-sm text-muted-foreground">{t("admin.nodes.runner.noCommand")}</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setByHand(false)}>
              {t("admin.nodes.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The banner over the list while runners need an update, or are newer than the panel. */
export function RunnerBanner({ nodes, t }: { nodes: RunnerNode[]; t: TFunction }) {
  const behind = nodes.filter((n) => needsUpdate(n)).length;
  const ahead = nodes.some((n) => n.state === "active" && n.runnerSupport === "too-new");
  if (!behind && !ahead) return null;
  return (
    <div
      data-testid="runner-banner"
      className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <div className="space-y-1">
        {behind > 0 && <p className="text-foreground">{t("admin.nodes.runner.banner", { count: String(behind) })}</p>}
        {ahead && <p className="text-foreground">{t("admin.nodes.runner.bannerNewer")}</p>}
      </div>
    </div>
  );
}
