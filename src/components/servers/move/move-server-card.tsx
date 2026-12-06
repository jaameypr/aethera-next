"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ArrowRightLeft, Info, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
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
import type { MoveRequest } from "@/lib/moves/types";
import { LOCAL_HOST, MOVE_BUSY, hostName, moveBlocksNew, readError, toastError } from "./move-text";
import { useServerMove } from "./server-move-context";
import { TargetHosts, type TargetHost } from "./target-hosts";

export const WARN_MIN = 10;
export const WARN_MAX = 300;
const WARN_DEFAULT = 30;
const PORT_MIN = 1;
const PORT_MAX = 65535;

/**
 * Server settings → "Move to…": the hosts open to the project except the
 * one the server is on, the game port it gets there (its own unless that is
 * taken), an optional chat warning before the stop, and a confirmation.
 * For the project's owner and admins (they place servers).
 */
export function MoveServerCard({
  serverId,
  serverName,
  serverPort,
  projectKey,
  currentHost,
  disabled = false,
}: {
  serverId: string;
  serverName: string;
  /** The server's game port now: the one it keeps on the target unless another is entered. */
  serverPort: number;
  projectKey: string;
  /** "local" or the node's id the server is on now. */
  currentHost: string;
  /** Nothing can be moved now (the server's node cannot be reached). */
  disabled?: boolean;
}) {
  const router = useRouter();
  const { t } = useLocale();
  const ctx = useServerMove();
  const [hosts, setHosts] = useState<TargetHost[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [warn, setWarn] = useState(false);
  const [seconds, setSeconds] = useState(String(WARN_DEFAULT));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [port, setPort] = useState(String(serverPort));
  /** The panel's message when the port was taken on the target. */
  const [portTaken, setPortTaken] = useState<string | null>(null);
  const portInput = useRef<HTMLInputElement>(null);
  /** The port was refused: the field gets the focus once the dialog is closed. */
  const focusPort = useRef(false);

  useEffect(() => {
    if (!confirming && focusPort.current) portInput.current?.focus();
  }, [confirming, portTaken]);

  useEffect(() => {
    let current = true;
    fetch(`/api/projects/${projectKey}/hosts`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const list = (await res.json()) as TargetHost[];
        if (current) setHosts(Array.isArray(list) ? list : []);
      })
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [projectKey]);

  const move = ctx?.move ?? null;
  const blocked = moveBlocksNew(move);
  const targets = (hosts ?? []).filter((h) => h.id !== currentHost);
  const chosen = targets.find((h) => h.id === target && (h.online || h.id === LOCAL_HOST)) ?? null;
  const from = hosts?.find((h) => h.id === currentHost) ?? null;

  const warnSeconds = Number(seconds);
  const warnValid = !warn || (Number.isInteger(warnSeconds) && warnSeconds >= WARN_MIN && warnSeconds <= WARN_MAX);
  const portNumber = Number(port);
  const portValid = port.trim() !== "" && Number.isInteger(portNumber) && portNumber >= PORT_MIN && portNumber <= PORT_MAX;
  const otherPort = portValid && portNumber !== serverPort;
  const canMove = !disabled && !blocked && !!chosen && warnValid && portValid && !busy;

  const start = async () => {
    if (!chosen) return;
    setBusy(true);
    try {
      const body: MoveRequest = {
        to: chosen.id,
        ...(warn ? { warnSeconds } : {}),
        // The server's own port is the default there: sent only when another was entered.
        ...(otherPort ? { port: portNumber } : {}),
      };
      const res = await fetch(`/api/servers/${serverId}/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const refused = await readError(res);
        toastError(refused, t, "servers.move.startFailed");
        // The port is taken there: say so at the field, and let another be entered.
        if (refused.code === "PORT_IN_USE") {
          setPortTaken(refused.error ?? t("servers.move.errors.PORT_IN_USE"));
          focusPort.current = true;
          setConfirming(false);
        }
        return;
      }
      toast.success(t("servers.move.started", { server: serverName, host: hostName(chosen, t) }));
      setConfirming(false);
      router.refresh();
      await ctx?.reload();
    } catch {
      toast.error(t("servers.move.startFailed"));
    } finally {
      setBusy(false);
    }
  };

  // Why nothing can be started now, if so (a node away is said at the top of the tab).
  const reason =
    move && MOVE_BUSY.has(move.state)
      ? t("servers.move.busy")
      : blocked
        ? t("servers.move.awaitingConfirm")
        : null;

  return (
    <Card data-testid="move-server-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ArrowRightLeft className="h-4 w-4" />
          {t("servers.move.cardTitle")}
        </CardTitle>
        <CardDescription>{t("servers.move.cardDesc")}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {reason && (
          <div role="status" className="rounded-md border border-warning/40 bg-warning-muted p-3 text-sm text-foreground">
            {reason}
          </div>
        )}

        <div className="space-y-2">
          <Label>{t("servers.move.target")}</Label>
          {failed ? (
            <p className="text-sm text-destructive">{t("servers.move.hostsFailed")}</p>
          ) : hosts === null ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("servers.move.loadingHosts")}
            </p>
          ) : targets.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("servers.move.noTargets")}</p>
          ) : (
            <TargetHosts
              hosts={targets}
              value={target}
              onChange={setTarget}
              label={t("servers.move.target")}
              disabled={disabled || blocked}
            />
          )}
        </div>

        <div className="space-y-1">
          <Label htmlFor="move-port">{t("servers.move.port")}</Label>
          <Input
            id="move-port"
            ref={portInput}
            type="number"
            min={PORT_MIN}
            max={PORT_MAX}
            step={1}
            value={port}
            disabled={disabled || blocked}
            onChange={(e) => {
              setPort(e.target.value);
              setPortTaken(null);
            }}
            className="w-32"
            aria-invalid={!portValid || !!portTaken}
            aria-describedby="move-port-hint"
          />
          <div id="move-port-hint" className="space-y-0.5 text-xs">
            {portTaken && <p className="text-destructive">{portTaken}</p>}
            <p className={portValid ? "text-muted-foreground" : "text-destructive"}>
              {t("servers.move.portHint", { port: serverPort })}
            </p>
          </div>
        </div>

        <div className="flex items-start gap-2 rounded-md border border-info/30 bg-info-muted px-3 py-2 text-sm text-foreground">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
          <span>{t("servers.move.notice")}</span>
        </div>

        <div className="space-y-3 rounded-lg border border-border p-4">
          <label htmlFor="move-warn" className="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <Checkbox
              id="move-warn"
              checked={warn}
              disabled={disabled || blocked}
              onCheckedChange={(on) => setWarn(on === true)}
            />
            {t("servers.move.warn")}
          </label>
          {warn && (
            <div className="space-y-1 pl-6">
              <Label htmlFor="move-warn-seconds">{t("servers.move.warnSeconds")}</Label>
              <Input
                id="move-warn-seconds"
                type="number"
                min={WARN_MIN}
                max={WARN_MAX}
                step={1}
                value={seconds}
                onChange={(e) => setSeconds(e.target.value)}
                className="w-32"
                aria-invalid={!warnValid}
                aria-describedby="move-warn-seconds-hint"
              />
              <p
                id="move-warn-seconds-hint"
                className={warnValid ? "text-xs text-muted-foreground" : "text-xs text-destructive"}
              >
                {t("servers.move.warnSecondsHint", { min: WARN_MIN, max: WARN_MAX })}
              </p>
            </div>
          )}
        </div>
      </CardContent>

      <CardFooter>
        <Button
          onClick={() => {
            focusPort.current = false;
            setConfirming(true);
          }}
          disabled={!canMove}
        >
          <ArrowRightLeft className="mr-1.5 h-4 w-4" />
          {chosen ? t("servers.move.moveTo", { host: hostName(chosen, t) }) : t("servers.move.moveButton")}
        </Button>
      </CardFooter>

      <Dialog open={confirming} onOpenChange={(next) => !busy && setConfirming(next)}>
        <DialogContent
          onCloseAutoFocus={(e) => {
            // After a refused port the field keeps the focus, not the button that opened the dialog.
            if (!focusPort.current) return;
            e.preventDefault();
            focusPort.current = false;
            portInput.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t("servers.move.dialogTitle", { server: serverName, host: hostName(chosen, t) })}
            </DialogTitle>
            <DialogDescription>
              {t("servers.move.dialogFromTo", {
                from: from ? hostName(from, t) : t("servers.move.currentHost"),
                to: hostName(chosen, t),
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>{t("servers.move.notice")}</p>
            {otherPort && (
              <p className="text-foreground">
                {t("servers.move.dialogPort", { host: hostName(chosen, t), port: portNumber })}
              </p>
            )}
            <p className="text-foreground">
              {warn
                ? t("servers.move.dialogWarn", { seconds: warnSeconds })
                : t("servers.move.dialogNoWarn")}
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)} disabled={busy}>
              {t("servers.move.cancel")}
            </Button>
            <Button onClick={() => void start()} disabled={busy || !chosen}>
              {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ArrowRightLeft className="mr-1 h-4 w-4" />}
              {t("servers.move.start")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
