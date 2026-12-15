"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Ban,
  Check,
  CheckCircle2,
  Clock,
  DatabaseBackup,
  FolderInput,
  Loader2,
  RotateCcw,
  TriangleAlert,
  Undo2,
} from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import type { MoveView } from "@/lib/moves/types";
import { cn } from "@/lib/utils";
import { backupCount, hostName, LOCAL_HOST, readError, reasonText, toastError, type Reason } from "./move-text";
import { useServerMove } from "./server-move-context";

type Action = "confirm" | "revert" | "giveUp" | "markAgain" | "giveUpWait" | "backupsBack" | "backupsKeep";

/** Where each action is sent, and what is said when it fails. */
const ACTIONS: Record<Action, { path: string; failed: string }> = {
  confirm: { path: "confirm", failed: "servers.move.confirmFailed" },
  revert: { path: "revert", failed: "servers.move.revertFailed" },
  giveUp: { path: "give-up", failed: "servers.move.giveUpFailed" },
  markAgain: { path: "mark-again", failed: "servers.move.markAgainFailed" },
  giveUpWait: { path: "give-up-wait", failed: "servers.move.giveUpWaitFailed" },
  backupsBack: { path: "target-backups", failed: "servers.move.targetBackupsFailedToast" },
  backupsKeep: { path: "target-backups", failed: "servers.move.targetBackupsFailedToast" },
};

/** What each action sends, when it sends more than nothing. */
function bodyOf(action: Action, backPort: number | null): string | undefined {
  if (action === "revert") return JSON.stringify({ understood: true, ...(backPort !== null ? { port: backPort } : {}) });
  if (action === "backupsBack") return JSON.stringify({ action: "back" });
  if (action === "backupsKeep") return JSON.stringify({ action: "keep" });
  return undefined;
}

/** Cleanups (see MOVE_CLEANUPS) owed to the host the server came from; the others are owed to the target. */
const ON_SOURCE = new Set(["restartOnSource", "setAside", "restoreAsideOnSource"]);

/** The copy waiting for a confirmation is the target's: the newer data, after going back. */
function leftOnTarget(move: MoveView): boolean {
  return !!move.left && move.left.host.id === move.to.id;
}

/**
 * The server's move at the top of its page: how far it is while it goes,
 * why it failed or is stuck, or what it left behind and what can be done
 * with that (confirm: delete the copy; go back to the state before the
 * move; give up a confirmation or a going back that keeps failing; set the
 * target's folder aside anyway once it lost the move's mark).
 */
export function MoveStatus() {
  const ctx = useServerMove();
  const { t } = useLocale();
  const [open, setOpen] = useState<Action | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);
  // Another port for going back, asked once going back was refused as its own is taken there.
  const [backPort, setBackPort] = useState<string | null>(null);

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
    setBackPort(null);
  };
  const backPortNumber = Number(backPort);
  const backPortValid =
    backPort === null ||
    (backPort.trim() !== "" && Number.isInteger(backPortNumber) && backPortNumber >= 1 && backPortNumber <= 65535);

  const act = async (action: Action) => {
    const { path, failed } = ACTIONS[action];
    setBusy(action);
    try {
      const body = bodyOf(action, backPort !== null ? backPortNumber : null);
      const res = await fetch(
        `/api/servers/${ctx.serverId}/move/${path}`,
        body !== undefined
          ? { method: "POST", headers: { "Content-Type": "application/json" }, body }
          : { method: "POST" },
      );
      if (!res.ok) {
        const error = await readError(res);
        if (action === "revert" && error.code === "PORT_IN_USE") {
          // The ways on: keep the move, or go back with another port (not by name: its port there is not the game's).
          toast.error(
            t(move.backByName ? "servers.move.revertPortTakenByName" : "servers.move.revertPortTaken", { host: from }),
            error.error ? { description: error.error } : undefined,
          );
          if (!move.backByName && backPort === null) setBackPort("");
          return;
        }
        toastError(error, t, failed);
        return;
      }
      // A give-up that waits for the try that runs now is answered at once.
      const answer = (await res.json().catch(() => null)) as { move?: { givingUp?: boolean } } | null;
      toast.success(
        action === "confirm"
          ? t("servers.move.confirmedToast", { host: leftHost ?? from })
          : action === "revert"
            ? t("servers.move.revertStarted", { host: from })
            : action === "markAgain"
              ? t("servers.move.markedAgainToast", { host: to })
              : action === "giveUpWait"
                ? t("servers.move.waitGivenUpToast")
                : action === "backupsBack"
                  ? t("servers.move.targetBackupsBackToast", { host: from })
                  : action === "backupsKeep"
                    ? move.targetBackups?.count === 0
                      ? t("servers.move.targetBackupsDismissedToast")
                      : t("servers.move.targetBackupsKeptToast", { host: to })
                    : answer?.move?.givingUp
                      ? t("servers.move.givingUpToast")
                      : t("servers.move.givenUpToast"),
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
      {move.pending.includes("restoreAsideOnSource") && (
        <li className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {t("servers.move.pendingRestoreAside", { host: from })}
        </li>
      )}
      {waitsFor.map((host) => (
        <li key={host} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {t("servers.move.pending", { host })}
        </li>
      ))}
      {move.canGiveUpWait && (
        <li>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setOpen("giveUpWait")}>
            <Ban className="mr-1 h-4 w-4" />
            {t("servers.move.giveUpWait")}
          </Button>
        </li>
      )}
    </ul>
  );
  const giveUpWaitDialog = (
    <Dialog open={open === "giveUpWait"} onOpenChange={(next) => !next && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("servers.move.giveUpWaitTitle")}</DialogTitle>
          <DialogDescription>
            {t("servers.move.giveUpWaitDesc", { hosts: move.giveUpWaitHosts.map((host) => hostName(host, t)).join(", ") })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy !== null}>
            {t("servers.move.cancel")}
          </Button>
          {/* Nothing is removed: what it leaves is listed. */}
          <Button onClick={() => void act("giveUpWait")} disabled={busy !== null}>
            {busy === "giveUpWait" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Ban className="mr-1 h-4 w-4" />}
            {t("servers.move.giveUpWait")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  // What a cleanup that was given up left, and the backups made on the target after going back.
  const after = (
    <>
      {move.waitGivenUp.length > 0 && <WaitGivenUp entries={move.waitGivenUp} />}
      {move.targetBackups && (
        <TargetBackups
          backups={move.targetBackups}
          from={from}
          to={to}
          busy={busy}
          onAction={(action) => void act(action)}
        />
      )}
    </>
  );

  // Confirmed: nothing more to do here, unless a cleanup still waits, the
  // confirmation or a cleanup was given up and left something for an admin to
  // remove, or backups made on the target wait for a decision.
  if (move.state === "confirmed") {
    if (!pending && !move.givenUp && !move.waitGivenUp.length && !move.targetBackups) return null;
    return (
      <div data-testid="move-status" className="mb-4 space-y-2">
        {move.givenUp && <GivenUp givenUp={move.givenUp} />}
        {pending && <div className="rounded-lg border border-border p-3">{pending}</div>}
        {after}
        {giveUpWaitDialog}
      </div>
    );
  }

  // Why it failed, or why going back or the confirmation is stuck. A host
  // the reason names is the panel's own machine in the words used for it.
  const params =
    move.errorParams?.host === LOCAL_HOST ? { ...move.errorParams, host: t("servers.hosts.local") } : move.errorParams;
  const reason = reasonText(move.errorCode, params, move.error, t);
  const going = move.state === "moving" || move.state === "reverting" || move.state === "confirming";

  return (
    <div data-testid="move-status" className="mb-4">
      {going && (
        <Banner
          tone={reason ? "warning" : "info"}
          icon={
            reason ? (
              <TriangleAlert className="h-4 w-4" aria-hidden />
            ) : (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            )
          }
          live
        >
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
          {move.copy && <CopyProgress copy={move.copy} />}
          {move.step === "queued" && (
            <p className="text-xs text-muted-foreground">{t("servers.move.queuedHint")}</p>
          )}
          {move.waitingFor && (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {t("servers.move.waitingFor", { host: hostName(move.waitingFor, t) })}
            </p>
          )}
          <ReasonLines reason={reason} />
          {move.givingUp && <p className="text-foreground/90">{t("servers.move.givingUp")}</p>}
          {(move.canMarkAgain || move.canGiveUp) && (
            <div className="flex flex-wrap gap-2">
              {move.canMarkAgain && (
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setOpen("markAgain")}>
                  <FolderInput className="mr-1 h-4 w-4" />
                  {t("servers.move.markAgain")}
                </Button>
              )}
              {move.canGiveUp && (
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setOpen("giveUp")}>
                  <Ban className="mr-1 h-4 w-4" />
                  {t("servers.move.giveUp")}
                </Button>
              )}
            </div>
          )}
          {pending}
        </Banner>
      )}

      {move.state === "failed" && (
        <Banner tone="destructive" icon={<TriangleAlert className="h-4 w-4" aria-hidden />} alert>
          <p className="font-medium text-destructive">{title("failedTitle")}</p>
          <ReasonLines reason={reason} />
          <NotRestarted move={move} host={from} />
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
          <ReasonLines reason={reason} />
          <Left move={move} leftHost={leftHost} busy={busy} onAction={setOpen} />
          {pending}
        </Banner>
      )}

      {move.state === "reverted" && (
        <Banner tone="info" icon={<RotateCcw className="h-4 w-4" aria-hidden />}>
          <p className="font-medium text-foreground">{t("servers.move.revertedTitle", { host: from })}</p>
          <ReasonLines reason={reason} />
          {move.notRestartedCode === "PORT_TAKEN" && <NotRestarted move={move} host={from} />}
          <Left move={move} leftHost={leftHost} busy={busy} onAction={setOpen} />
          {pending}
        </Banner>
      )}

      {(move.waitGivenUp.length > 0 || move.targetBackups) && <div className="mt-2 space-y-2">{after}</div>}
      {giveUpWaitDialog}

      <Dialog open={open === "confirm"} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("servers.move.confirmTitle")}</DialogTitle>
            <DialogDescription>
              {leftOnTarget(move)
                ? t("servers.move.confirmDescTarget", { host: leftHost ?? to })
                : t("servers.move.confirmDesc", { host: leftHost ?? from })}
            </DialogDescription>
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
          {backPort !== null && (
            <div className="space-y-1">
              <Label htmlFor="move-back-port">{t("servers.move.revertPort", { host: from })}</Label>
              <Input
                id="move-back-port"
                type="number"
                min={1}
                max={65535}
                step={1}
                value={backPort}
                onChange={(e) => setBackPort(e.target.value)}
                className="w-32"
                aria-invalid={!backPortValid}
                aria-describedby="move-back-port-hint"
              />
              <p id="move-back-port-hint" className={cn("text-xs", backPortValid ? "text-muted-foreground" : "text-destructive")}>
                {t("servers.move.revertPortHint")}
              </p>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={busy !== null}>
              {t("servers.move.cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => void act("revert")}
              disabled={!understood || busy !== null || !backPortValid}
            >
              {busy === "revert" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Undo2 className="mr-1 h-4 w-4" />}
              {t("servers.move.revertAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={open === "giveUp"} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {move.state === "confirming"
                ? t("servers.move.giveUpConfirmTitle")
                : t("servers.move.giveUpRevertTitle")}
            </DialogTitle>
            <DialogDescription>
              {move.state === "confirming"
                ? t("servers.move.giveUpConfirmDesc", { host: leftHost ?? from })
                : t("servers.move.giveUpRevertDesc", { host: from })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={busy !== null}>
              {t("servers.move.cancel")}
            </Button>
            <Button variant="destructive" onClick={() => void act("giveUp")} disabled={busy !== null}>
              {busy === "giveUp" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Ban className="mr-1 h-4 w-4" />}
              {t("servers.move.giveUp")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={open === "markAgain"} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("servers.move.markAgainTitle")}</DialogTitle>
            <DialogDescription>{t("servers.move.markAgainDesc", { host: to })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={busy !== null}>
              {t("servers.move.cancel")}
            </Button>
            <Button onClick={() => void act("markAgain")} disabled={busy !== null}>
              {busy === "markAgain" ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <FolderInput className="mr-1 h-4 w-4" />
              )}
              {t("servers.move.markAgain")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Not started again on the source, and why where the page has words of its own. */
function NotRestarted({ move, host }: { move: MoveView; host: string }) {
  const { t } = useLocale();
  if (!move.notRestarted) return null;
  const key =
    move.notRestartedCode === "ROUTER_PORT"
      ? "servers.move.notRestartedRouterPort"
      : move.notRestartedCode === "PORT_TAKEN"
        ? "servers.move.notRestartedPortTaken"
        : "servers.move.notRestarted";
  return <p className="text-foreground/90">{t(key, { host })}</p>;
}

/** Why the move failed or is stuck, and the panel's own words where the reason cannot say more. */
function ReasonLines({ reason }: { reason: Reason | null }) {
  const { t } = useLocale();
  if (!reason) return null;
  return (
    <>
      <p className="break-words text-foreground/90">{reason.text}</p>
      {reason.detail && (
        <p className="break-words text-xs text-muted-foreground">
          {t("servers.move.details", { detail: reason.detail })}
        </p>
      )}
    </>
  );
}

/** What a given-up confirmation left on a host: an admin removes it there by hand. */
function GivenUp({ givenUp }: { givenUp: NonNullable<MoveView["givenUp"]> }) {
  const { t } = useLocale();
  const listed = givenUp.folder != null || givenUp.archiveCount > 0;
  return (
    <Banner tone="warning" icon={<TriangleAlert className="h-4 w-4" aria-hidden />}>
      <p className="font-medium text-foreground">{t("servers.move.givenUpTitle")}</p>
      {listed && (
        <>
          <p className="text-foreground/90">{t("servers.move.givenUpLeft", { host: hostName(givenUp.host, t) })}</p>
          <ul className="space-y-1 text-xs">
            {givenUp.folder != null && (
              <li className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="text-muted-foreground">{t("servers.move.givenUpFolder")}</span>
                <code className="break-all font-mono text-foreground">{givenUp.folder}</code>
              </li>
            )}
            {givenUp.archives.map((name) => (
              <li key={name} className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="text-muted-foreground">{t("servers.move.givenUpArchive")}</span>
                <code className="break-all font-mono text-foreground">{name}</code>
              </li>
            ))}
            {/* Their names only for who may see the server's backups. */}
            {givenUp.archives.length === 0 && givenUp.archiveCount > 0 && (
              <li className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="text-muted-foreground">{t("servers.move.givenUpArchive")}</span>
                <span className="text-foreground">{backupCount(givenUp.archiveCount, t)}</span>
              </li>
            )}
          </ul>
        </>
      )}
    </Banner>
  );
}

/** How much of the move's copy (its folder's files, then its backups) passed so far. */
function CopyProgress({ copy }: { copy: NonNullable<MoveView["copy"]> }) {
  const { t } = useLocale();
  // No total while a backup's size is not known yet: how much passed, and a bar without a value.
  const total = copy.total;
  const percent = total === null ? null : total > 0 ? Math.min(100, Math.floor((copy.bytes / total) * 100)) : 0;
  return (
    <div className="space-y-1" data-testid="move-copy">
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-label={t("servers.move.copyProgressLabel")}
      >
        {percent !== null && <div className="h-full bg-info transition-[width]" style={{ width: `${percent}%` }} />}
      </div>
      <p className="text-xs text-muted-foreground">
        {total === null
          ? t("servers.move.copyProgressNoTotal", { done: formatBytes(copy.bytes, 1) })
          : t("servers.move.copyProgress", {
              done: formatBytes(copy.bytes, 1),
              total: formatBytes(total, 1),
              percent: percent ?? 0,
            })}
      </p>
    </div>
  );
}

/** What cleanups an admin stopped waiting for left where: removed by hand, if at all. */
function WaitGivenUp({ entries }: { entries: MoveView["waitGivenUp"] }) {
  const { t } = useLocale();
  return (
    <Banner tone="warning" icon={<TriangleAlert className="h-4 w-4" aria-hidden />}>
      <p className="font-medium text-foreground">{t("servers.move.waitGivenUpTitle")}</p>
      {entries.map((entry, i) => (
        <div key={`${entry.cleanup}-${i}`} className="space-y-1">
          <p className="text-foreground/90">
            {entry.folder != null || entry.archiveCount > 0
              ? t("servers.move.waitGivenUpLeft", { host: hostName(entry.host, t) })
              : t("servers.move.waitGivenUpNothing", { host: hostName(entry.host, t) })}
          </p>
          <ul className="space-y-1 text-xs">
            {entry.folder != null && (
              <li className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="text-muted-foreground">{t("servers.move.givenUpFolder")}</span>
                <code className="break-all font-mono text-foreground">{entry.folder}</code>
              </li>
            )}
            {entry.archives.map((name) => (
              <li key={name} className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="text-muted-foreground">{t("servers.move.givenUpArchive")}</span>
                <code className="break-all font-mono text-foreground">{name}</code>
              </li>
            ))}
            {/* Their names only for who may see the server's backups. */}
            {entry.archives.length === 0 && entry.archiveCount > 0 && (
              <li className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="text-muted-foreground">{t("servers.move.givenUpArchive")}</span>
                <span className="text-foreground">{backupCount(entry.archiveCount, t)}</span>
              </li>
            )}
          </ul>
        </div>
      ))}
    </Banner>
  );
}

/** Backups made on the target while the server was there, after it went back: move them back, or keep them. */
function TargetBackups({
  backups,
  from,
  to,
  busy,
  onAction,
}: {
  backups: NonNullable<MoveView["targetBackups"]>;
  from: string;
  to: string;
  busy: Action | null;
  onAction: (action: "backupsBack" | "backupsKeep") => void;
}) {
  const { t } = useLocale();
  return (
    <Banner tone="info" icon={<DatabaseBackup className="h-4 w-4" aria-hidden />} live={backups.moving}>
      {(backups.moving || backups.count > 0) && (
        <p className="font-medium text-foreground">
          {backups.moving
            ? t("servers.move.targetBackupsMoving", { from: to, to: from })
            : t("servers.move.targetBackupsTitle", { host: to })}
        </p>
      )}
      {/* Their names only for who may see the server's backups: others, how many. */}
      {backups.items.length === 0 && backups.count > 0 && (
        <p className="text-xs text-muted-foreground">{backupCount(backups.count, t)}</p>
      )}
      {backups.items.length > 0 && (
        <ul className="space-y-1 text-xs" data-testid="move-target-backups">
          {backups.items.map((b) => (
            <li key={b.id} className="flex flex-wrap items-baseline gap-x-1.5">
              <code className="break-all font-mono text-foreground">{b.name}</code>
              <span className="text-muted-foreground">
                {b.size != null ? formatBytes(b.size, 1) : t("servers.move.sizeUnknown")}
              </span>
            </li>
          ))}
        </ul>
      )}
      {backups.failed.length > 0 && (
        <div className="space-y-1">
          <p className="text-foreground/90">{t("servers.move.targetBackupsFailed")}</p>
          <ul className="space-y-1 text-xs">
            {backups.failed.map((f, i) => (
              <li key={`${f.id}-${i}`} className="break-words">
                <code className="font-mono text-foreground">{f.name}</code>
                <span className="text-muted-foreground"> — {f.error}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {(backups.canMoveBack || backups.canKeep) && (
        <div className="flex flex-wrap gap-2">
          {backups.canMoveBack && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => onAction("backupsBack")}>
              {busy === "backupsBack" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Undo2 className="mr-1 h-4 w-4" />}
              {t("servers.move.targetBackupsBack", { host: from })}
            </Button>
          )}
          {backups.canKeep && (
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onAction("backupsKeep")}>
              {busy === "backupsKeep" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Check className="mr-1 h-4 w-4" />}
              {/* None left to keep: what moving them back could not do is only dismissed. */}
              {backups.count > 0 ? t("servers.move.targetBackupsKeep", { host: to }) : t("servers.move.targetBackupsDismiss")}
            </Button>
          )}
        </div>
      )}
    </Banner>
  );
}

const TONES = {
  info: { box: "border-info/40 bg-info-muted", icon: "text-info" },
  success: { box: "border-success/40 bg-success-muted", icon: "text-success" },
  warning: { box: "border-warning/40 bg-warning-muted", icon: "text-warning" },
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
      {move.state === "failed" && leftOnTarget(move) && (
        <p className="text-muted-foreground">
          {t("servers.move.leftAfterFailure", { from: hostName(move.from, t), to: leftHost })}
        </p>
      )}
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
