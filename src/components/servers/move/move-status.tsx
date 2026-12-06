"use client";

import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Check, CheckCircle2, Clock, Loader2, RotateCcw, TriangleAlert, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import type { MoveView } from "@/lib/moves/types";
import { cn } from "@/lib/utils";
import { backupCount, hostName, readError, toastError } from "./move-text";
import { useServerMove } from "./server-move-context";

type Action = "confirm" | "revert";

/** Cleanups (see MOVE_CLEANUPS) owed to the host the server came from; the others are owed to the target. */
const ON_SOURCE = new Set(["restartOnSource", "setAside"]);

/**
 * The server's move at the top of its page: how far it is while it goes,
 * why it failed, or what it left behind and what can be done with that
 * (confirm: delete the copy; go back to the state before the move).
 */
export function MoveStatus() {
  const ctx = useServerMove();
  const { t } = useLocale();
  const [open, setOpen] = useState<Action | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);

  const move = ctx?.move ?? null;
  if (!ctx || !move) return null;

  const from = hostName(move.from, t);
  const to = hostName(move.to, t);
  const leftHost = move.left ? hostName(move.left.host, t) : null;
  // Another game port on the target, when one was picked: the titles name it.
  const title = (key: "movingTitle" | "failedTitle" | "movedTitle") =>
    move.port
      ? t(`servers.move.${key}Port`, { from, to, port: move.port })
      : t(`servers.move.${key}`, { from, to });

  const close = () => {
    setOpen(null);
    setUnderstood(false);
  };

  const act = async (action: Action) => {
    const failed = action === "confirm" ? "servers.move.confirmFailed" : "servers.move.revertFailed";
    setBusy(action);
    try {
      const res = await fetch(
        `/api/servers/${ctx.serverId}/move/${action}`,
        action === "revert"
          ? {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ understood: true }),
            }
          : { method: "POST" },
      );
      if (!res.ok) {
        toastError(await readError(res), t, failed);
        return;
      }
      toast.success(
        action === "confirm"
          ? t("servers.move.confirmedToast", { host: leftHost ?? from })
          : t("servers.move.revertStarted", { host: from }),
      );
      close();
      ctx.refreshPage();
      await ctx.reload();
    } catch {
      toast.error(t(failed));
    } finally {
      setBusy(null);
    }
  };

  // What still waits for a host that cannot be reached: one line per host, and the restart said apart.
  const waitsFor = [...new Set(move.pending.map((kind) => (ON_SOURCE.has(kind) ? from : to)))];
  const pending = move.pending.length > 0 && (
    <ul className="space-y-1">
      {move.pending.includes("restartOnSource") && (
        <li className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {t("servers.move.pendingRestart", { host: from })}
        </li>
      )}
      {waitsFor.map((host) => (
        <li key={host} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {t("servers.move.pending", { host })}
        </li>
      ))}
    </ul>
  );

  // Confirmed: nothing more to do here, unless a cleanup still waits.
  if (move.state === "confirmed") {
    return pending ? (
      <div data-testid="move-status" className="mb-4 rounded-lg border border-border p-3">
        {pending}
      </div>
    ) : null;
  }

  return (
    <div data-testid="move-status" className="mb-4">
      {(move.state === "moving" || move.state === "reverting" || move.state === "confirming") && (
        <Banner tone="info" icon={<Loader2 className="h-4 w-4 animate-spin" aria-hidden />} live>
          <p className="font-medium text-foreground">
            {move.state === "moving"
              ? title("movingTitle")
              : move.state === "reverting"
                ? t("servers.move.revertingTitle", { from: to, to: from })
                : t("servers.move.confirmingTitle", { host: leftHost ?? from })}
          </p>
          {move.state !== "confirming" && (
            <p className="text-muted-foreground">{t(`servers.move.steps.${move.step}`)}</p>
          )}
          {pending}
        </Banner>
      )}

      {move.state === "failed" && (
        <Banner tone="destructive" icon={<TriangleAlert className="h-4 w-4" aria-hidden />} alert>
          <p className="font-medium text-destructive">{title("failedTitle")}</p>
          {move.error && <p className="break-words text-muted-foreground">{move.error}</p>}
          {move.logLines.length > 0 && (
            <details className="group">
              <summary className="cursor-pointer select-none text-xs font-medium text-foreground/80 hover:text-foreground">
                {t("servers.move.logLines", { count: move.logLines.length })}
              </summary>
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-muted p-2 font-mono text-xs leading-relaxed text-foreground/80">
                {move.logLines.join("\n")}
              </pre>
            </details>
          )}
          <Left move={move} leftHost={leftHost} busy={busy} onAction={setOpen} />
          {pending}
        </Banner>
      )}

      {move.state === "moved" && (
        <Banner tone="success" icon={<CheckCircle2 className="h-4 w-4" aria-hidden />}>
          <p className="font-medium text-foreground">{title("movedTitle")}</p>
          <Left move={move} leftHost={leftHost} busy={busy} onAction={setOpen} />
          {pending}
        </Banner>
      )}

      {move.state === "reverted" && (
        <Banner tone="info" icon={<RotateCcw className="h-4 w-4" aria-hidden />}>
          <p className="font-medium text-foreground">{t("servers.move.revertedTitle", { host: from })}</p>
          <Left move={move} leftHost={leftHost} busy={busy} onAction={setOpen} />
          {pending}
        </Banner>
      )}

      <Dialog open={open === "confirm"} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("servers.move.confirmTitle")}</DialogTitle>
            <DialogDescription>{t("servers.move.confirmDesc", { host: leftHost ?? from })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={busy !== null}>
              {t("servers.move.cancel")}
            </Button>
            <Button variant="destructive" onClick={() => void act("confirm")} disabled={busy !== null}>
              {busy === "confirm" && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t("servers.move.confirmAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={open === "revert"} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("servers.move.revertTitle")}</DialogTitle>
            <DialogDescription>{t("servers.move.revertDesc")}</DialogDescription>
          </DialogHeader>
          <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-sm text-foreground">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <span>{t("servers.move.revertWarning", { from, to })}</span>
          </div>
          <label htmlFor="move-understood" className="flex cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              id="move-understood"
              checked={understood}
              onCheckedChange={(on) => setUnderstood(on === true)}
            />
            {t("servers.move.understood")}
          </label>
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={busy !== null}>
              {t("servers.move.cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => void act("revert")}
              disabled={!understood || busy !== null}
            >
              {busy === "revert" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Undo2 className="mr-1 h-4 w-4" />}
              {t("servers.move.revertAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const TONES = {
  info: { box: "border-info/40 bg-info-muted", icon: "text-info" },
  success: { box: "border-success/40 bg-success-muted", icon: "text-success" },
  destructive: { box: "border-destructive/40 bg-destructive-muted", icon: "text-destructive" },
} as const;

/** A banner as the other ones at the top of the server page. */
function Banner({
  tone,
  icon,
  live = false,
  alert = false,
  children,
}: {
  tone: keyof typeof TONES;
  icon: React.ReactNode;
  live?: boolean;
  alert?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      role={alert ? "alert" : "status"}
      aria-live={live ? "polite" : undefined}
      className={cn("flex gap-3 rounded-lg border p-3 text-sm", TONES[tone].box)}
    >
      <span className={cn("mt-0.5 shrink-0", TONES[tone].icon)}>{icon}</span>
      <div className="min-w-0 flex-1 space-y-2">{children}</div>
    </div>
  );
}

/** What the move left on a host, and what can be done with it. */
function Left({
  move,
  leftHost,
  busy,
  onAction,
}: {
  move: MoveView;
  leftHost: string | null;
  busy: Action | null;
  onAction: (action: Action) => void;
}) {
  const { t } = useLocale();
  if (!move.left || !leftHost) return null;
  const size = move.left.bytes != null ? formatBytes(move.left.bytes, 1) : t("servers.move.sizeUnknown");
  return (
    <div className="space-y-2 rounded-md border border-border bg-background/60 p-3" data-testid="move-left">
      <p className="text-foreground/90">
        {t("servers.move.left", { host: leftHost, size, backups: backupCount(move.left.backups, t) })}
      </p>
      {(move.canConfirm || move.canRevert) && (
        <div className="flex flex-wrap gap-2">
          {move.canConfirm && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => onAction("confirm")}>
              <Check className="mr-1 h-4 w-4" />
              {t("servers.move.confirm")}
            </Button>
          )}
          {move.canRevert && (
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onAction("revert")}>
              <Undo2 className="mr-1 h-4 w-4" />
              {t("servers.move.revert")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
