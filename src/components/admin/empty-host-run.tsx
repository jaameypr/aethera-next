"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Archive, ArrowRightLeft, CheckCircle2, Clock, Loader2, Server, Square, Trash2, TriangleAlert } from "lucide-react";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLocale } from "@/context/locale-context";
import type {
  EmptyItemStateView,
  EmptyRunItemView,
  EmptyRunStateView,
  EmptyRunView,
  MoveHostView,
} from "@/lib/moves/types";
import { readError, reasonText, toastError } from "@/components/servers/move/move-text";
import type { ProjectOption } from "./node-settings-dialog";

/** A run that still goes on: the row asks for it again every few seconds. */
export const EMPTY_BUSY: ReadonlySet<EmptyRunStateView> = new Set(["running", "stopping", "confirming"]);

/** An item's reason: the run's own words first, then a move's. */
const REASONS = ["admin.nodes.empty.reasons", "servers.move.reasons"] as const;

type Variant = NonNullable<BadgeProps["variant"]>;

const RUN_BADGE: Record<EmptyRunStateView, Variant> = {
  running: "info",
  stopping: "warning",
  stopped: "secondary",
  done: "success",
  interrupted: "warning",
  confirming: "info",
  confirmed: "success",
};

const ITEM_BADGE: Record<EmptyItemStateView, Variant> = {
  waiting: "secondary",
  moving: "info",
  moved: "success",
  failed: "danger",
  skipped: "warning",
};

/**
 * The latest "empty this host" run of a host, under its row on Admin →
 * Nodes: each server (and backup of a deleted server) with its state, a
 * stop between two servers, and the one confirmation at the end. Shows
 * nothing when the host has no run, or its run was confirmed earlier.
 */
export function EmptyHostRun({
  hostId,
  projects = [],
  refreshKey = 0,
  pollMs = 2_000,
  onBusyChange,
  onSettled,
}: {
  /** "local" or the node's id. */
  hostId: string;
  /** To show a project's name instead of its key. */
  projects?: ProjectOption[];
  /** Changes when a run was started elsewhere on the page: ask again. */
  refreshKey?: number;
  pollMs?: number;
  /** Whether a run goes on now (the row's action waits for it). */
  onBusyChange?: (hostId: string, busy: boolean) => void;
  /** A run ended, or was confirmed: the servers are elsewhere now. */
  onSettled?: () => void;
}) {
  const { t } = useLocale();
  const [run, setRun] = useState<EmptyRunView | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState<"stop" | "confirm" | null>(null);
  const [confirmedHere, setConfirmedHere] = useState(false);
  const mounted = useRef(true);
  const wasGoing = useRef(false);
  const settled = useRef(onSettled);
  useEffect(() => {
    settled.current = onSettled;
  });

  const show = useCallback((next: EmptyRunView | null) => {
    const going = !!next && EMPTY_BUSY.has(next.state);
    if (wasGoing.current && !going) settled.current?.();
    wasGoing.current = going;
    setRun(next);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/nodes/${hostId}/empty`, { cache: "no-store" });
      // No run, or not allowed: nothing to show.
      if (!res.ok) return;
      const body = (await res.json()) as { run?: EmptyRunView | null };
      if (mounted.current) show(body.run ?? null);
    } catch {
      // asked again with the next poll
    }
  }, [hostId, show]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load, refreshKey]);

  // Followed too while a server it skipped moves with another port.
  const going = !!run && (EMPTY_BUSY.has(run.state) || run.items.some((i) => i.state === "moving"));
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(() => void load(), pollMs);
    return () => clearInterval(timer);
  }, [going, pollMs, load]);

  useEffect(() => {
    onBusyChange?.(hostId, going);
  }, [hostId, going, onBusyChange]);

  const name = (host: MoveHostView) => host.name ?? t("admin.nodes.localName");

  const act = async (action: "stop" | "confirm") => {
    const failed = action === "stop" ? "admin.nodes.empty.stopFailed" : "admin.nodes.empty.confirmFailed";
    setBusy(action);
    try {
      const res = await fetch(`/api/nodes/${hostId}/empty/${action}`, { method: "POST" });
      if (!res.ok) {
        toastError(await readError(res), t, failed);
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { run?: EmptyRunView | null };
      if (action === "confirm") {
        setConfirmOpen(false);
        setConfirmedHere(true);
        toast.success(t("admin.nodes.empty.confirmedToast", { from: run ? name(run.from) : "" }));
        settled.current?.();
      } else {
        toast.success(t("admin.nodes.empty.stopToast"));
      }
      if (body.run !== undefined) show(body.run);
      else await load();
    } catch {
      toast.error(t(failed));
    } finally {
      setBusy(null);
    }
  };

  if (!run) return null;

  const from = name(run.from);
  const to = name(run.to);
  // What the confirmation could not confirm yet is listed, never left out.
  const blocked = run.items.filter((i) => i.confirmBlocked).length;
  // Servers that went back: their newer data on the target is what a confirmation deletes for them.
  const wentBack = run.items.filter((i) => i.left === "target");
  const onSource = run.items.some((i) => i.left === "source");

  if (run.state === "confirmed" && blocked === 0) {
    return confirmedHere ? (
      <div
        data-testid="empty-run"
        role="status"
        className="flex items-center gap-2 border-t border-border px-4 py-3 text-sm text-success"
      >
        <CheckCircle2 className="h-4 w-4 shrink-0" />
        {t("admin.nodes.empty.confirmedNote", { from, to })}
      </div>
    ) : null;
  }

  const count = (state: EmptyItemStateView) => run.items.filter((i) => i.state === state).length;
  const projectName = (key: string | null) =>
    key == null ? null : (projects.find((p) => p.key === key)?.name ?? key);

  return (
    <div data-testid="empty-run" className="space-y-3 border-t border-border px-4 py-3">
      <div className="flex flex-wrap items-center gap-2" aria-live="polite">
        <p className="text-sm font-medium">{t("admin.nodes.empty.runTitle", { from, to })}</p>
        <Badge variant={RUN_BADGE[run.state]}>
          {EMPTY_BUSY.has(run.state) && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
          {t(`admin.nodes.empty.states.${run.state}`)}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {t("admin.nodes.empty.counts", {
            moved: count("moved"),
            failed: count("failed"),
            skipped: count("skipped"),
            waiting: count("waiting") + count("moving"),
          })}
        </span>
      </div>

      {run.state === "interrupted" && (
        <p className="text-xs text-muted-foreground">{t("admin.nodes.empty.interruptedHint")}</p>
      )}

      {blocked > 0 && (
        <p
          role="status"
          className="flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-xs text-foreground"
        >
          <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
          {t("admin.nodes.empty.blockedSummary", { count: blocked })}
        </p>
      )}

      {run.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("admin.nodes.empty.noItems")}</p>
      ) : (
        <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {run.items.map((item) => {
            const Icon = item.kind === "backup" ? Archive : Server;
            const project = projectName(item.projectKey);
            return (
              <li key={`${item.kind}-${item.id}`} data-testid="empty-item" className="flex items-start gap-3 px-3 py-2">
                <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-sm font-medium">{item.name}</span>
                    {item.kind === "backup" && (
                      <span className="text-xs text-muted-foreground">{t("admin.nodes.empty.backupItem")}</span>
                    )}
                    {project && <span className="text-xs text-muted-foreground">{project}</span>}
                  </div>
                  <ItemReason item={item} />
                  {item.canPickPort && <ItemPortPick hostId={hostId} item={item} onMoved={show} />}
                  <ItemBlocked item={item} />
                </div>
                <Badge variant={ITEM_BADGE[item.state]} className="shrink-0">
                  {item.state === "moving" && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
                  {t(`admin.nodes.empty.items.${item.state}`)}
                </Badge>
              </li>
            );
          })}
        </ul>
      )}

      {(run.canStop || run.canConfirm) && (
        <div className="flex flex-wrap gap-2">
          {run.canStop && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act("stop")}>
              {busy === "stop" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Square className="mr-1 h-4 w-4" />}
              {t("admin.nodes.empty.stop")}
            </Button>
          )}
          {run.canConfirm && (
            <Button
              size="sm"
              variant="outline"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy !== null}
              onClick={() => setConfirmOpen(true)}
            >
              <Trash2 className="mr-1 h-4 w-4" />
              {wentBack.length > 0 ? t("admin.nodes.empty.confirmAll") : t("admin.nodes.empty.confirm", { from })}
            </Button>
          )}
        </div>
      )}

      <Dialog open={confirmOpen} onOpenChange={(next) => !next && busy === null && setConfirmOpen(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {wentBack.length > 0
                ? t("admin.nodes.empty.confirmTitleAll")
                : t("admin.nodes.empty.confirmTitle", { from })}
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2">
                {/* The copies on this host: of what was moved (also when no item says where its copy is). */}
                {(onSource || wentBack.length === 0) && <p>{t("admin.nodes.empty.confirmDesc", { from, to })}</p>}
                {wentBack.length === 1 && (
                  <p>{t("admin.nodes.empty.confirmWentBackOne", { name: wentBack[0].name, from, to })}</p>
                )}
                {wentBack.length > 1 && (
                  <>
                    <p>{t("admin.nodes.empty.confirmWentBackMany", { count: wentBack.length, from, to })}</p>
                    <ul className="list-disc space-y-0.5 pl-5">
                      {wentBack.map((i) => (
                        <li key={`${i.kind}-${i.id}`}>{i.name}</li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={busy !== null}>
              {t("admin.nodes.cancel")}
            </Button>
            <Button variant="destructive" onClick={() => void act("confirm")} disabled={busy !== null}>
              {busy === "confirm" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Trash2 className="mr-1 h-4 w-4" />}
              {t("admin.nodes.empty.confirmAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Why an item was skipped or failed, in the user's words; the panel's English where they cannot say more. */
function ItemReason({ item }: { item: EmptyRunItemView }) {
  const { t } = useLocale();
  const reason = reasonText(item.reasonCode, item.reasonParams, item.reason, t, REASONS);
  if (!reason) return null;
  return (
    <>
      <p className="break-words text-xs text-muted-foreground">{reason.text}</p>
      {reason.detail && (
        <p className="break-words text-xs text-muted-foreground/80">
          {t("servers.move.details", { detail: reason.detail })}
        </p>
      )}
    </>
  );
}

/** A server skipped as its game port is taken on the target: moved there with another one. */
function ItemPortPick({
  hostId,
  item,
  onMoved,
}: {
  hostId: string;
  item: EmptyRunItemView;
  onMoved: (run: EmptyRunView | null) => void;
}) {
  const { t } = useLocale();
  const offered = item.reasonParams?.free;
  const [port, setPort] = useState(typeof offered === "number" ? String(offered) : "");
  const [busy, setBusy] = useState(false);
  const value = Number(port);
  const valid = port.trim() !== "" && Number.isInteger(value) && value >= 1 && value <= 65535;
  const inputId = `empty-port-${item.id}`;

  const move = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/nodes/${hostId}/empty/port`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverId: item.id, port: value }),
      });
      if (!res.ok) {
        toastError(await readError(res), t, "admin.nodes.empty.portFailed");
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { run?: EmptyRunView | null };
      toast.success(t("admin.nodes.empty.portStarted", { name: item.name, port: value }));
      if (body.run !== undefined) onMoved(body.run);
    } catch {
      toast.error(t("admin.nodes.empty.portFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-1.5 space-y-1">
      <p className="text-xs text-foreground/90">
        {typeof offered === "number"
          ? t("admin.nodes.empty.portOffer", { port: offered })
          : t("admin.nodes.empty.portOfferNone")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={inputId} className="sr-only">
          {t("admin.nodes.empty.portLabel", { name: item.name })}
        </Label>
        <Input
          id={inputId}
          type="number"
          min={1}
          max={65535}
          step={1}
          value={port}
          onChange={(e) => setPort(e.target.value)}
          className="h-8 w-28"
          aria-invalid={port !== "" && !valid}
        />
        <Button size="sm" variant="outline" disabled={!valid || busy} onClick={() => void move()}>
          {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ArrowRightLeft className="mr-1 h-4 w-4" />}
          {t("admin.nodes.empty.portMove")}
        </Button>
      </div>
    </div>
  );
}

/** Why the run's confirmation could not confirm this item yet. */
function ItemBlocked({ item }: { item: EmptyRunItemView }) {
  const { t } = useLocale();
  if (!item.confirmBlocked) return null;
  const { code, detail } = item.confirmBlocked;
  return (
    <>
      <p className="flex items-center gap-1 text-xs text-warning">
        <Clock className="h-3 w-3 shrink-0" aria-hidden />
        {t(`admin.nodes.empty.blocked.${code}`)}
      </p>
      {detail && (
        <p className="break-words text-xs text-muted-foreground">{t("servers.move.details", { detail })}</p>
      )}
    </>
  );
}
