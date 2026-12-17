"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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
import type { MovePreview, MoveRequest } from "@/lib/moves/types";
import { normaliseRouteName } from "@/host/rules/routing";
import { RouteNameField, nameRefused, type NameStatus } from "@/components/servers/connection-choice";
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
  routeName = null,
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
  /** The name the server has in its address: it is reached by name, not by a port of its own. */
  routeName?: string | null;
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
  // A server reached by name has no port of its own to keep: one is asked for where it needs one.
  const [port, setPort] = useState(routeName ? "" : String(serverPort));
  const [name, setName] = useState(routeName ?? "");
  const [nameStatus, setNameStatus] = useState<NameStatus>("idle");
  /** What the move would give on the target, with the query it answers. */
  const [preview, setPreview] = useState<{
    query: string;
    value: MovePreview | null;
  } | null>(null);
  /** The panel refused the name as taken: the preview is asked for again. */
  const [recheck, setRecheck] = useState(0);
  /** The name field stays once it was asked for, while another name is typed. */
  const [nameOpen, setNameOpen] = useState(false);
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
  const portValid =
    port.trim() !== "" && Number.isInteger(portNumber) && portNumber >= PORT_MIN && portNumber <= PORT_MAX;
  const routed = routeName !== null;
  const nameAsked = routed && name !== routeName ? normaliseRouteName(name) : null;
  const nameInvalid = routed && normaliseRouteName(name) === null;

  // What players will type after the move, asked from the panel as the target, name and port change.
  const query = useMemo(() => {
    if (!chosen) return null;
    const params = new URLSearchParams({ to: chosen.id });
    if (nameAsked) params.set("name", nameAsked);
    if (portValid && (!routed || port.trim() !== "")) params.set("port", String(portNumber));
    return params.toString();
  }, [chosen, nameAsked, portValid, portNumber, port, routed]);

  useEffect(() => {
    if (!query) return;
    let current = true;
    const timer = setTimeout(() => {
      fetch(`/api/servers/${serverId}/move?${query}`, { cache: "no-store" })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          const body = (await res.json()) as { preview?: MovePreview };
          if (current) setPreview({ query, value: body.preview ?? null });
        })
        .catch(() => current && setPreview({ query, value: null }));
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, serverId, recheck]);

  const shown = preview && preview.query === query ? preview.value : null;
  const answered = preview !== null && preview.query === query;
  const byName = routed && shown?.target.routing === "on";
  const nameTaken = byName && shown.target.nameTaken;
  useEffect(() => {
    if (nameTaken) setNameOpen(true);
  }, [nameTaken]);
  // A server reached by name needs a port wherever it is not reached by name; one by port always has one.
  const portAsked = !routed || (answered && !!shown && !byName);
  const routedKnown = !routed || (answered && !!shown);
  const otherPort = portValid && portNumber !== serverPort;
  const canMove =
    !disabled &&
    !blocked &&
    !!chosen &&
    warnValid &&
    !busy &&
    routedKnown &&
    (!portAsked || portValid) &&
    (!byName || (!nameTaken && !nameInvalid && !nameRefused(nameStatus)));

  const start = async () => {
    if (!chosen) return;
    setBusy(true);
    try {
      const body: MoveRequest = {
        to: chosen.id,
        ...(warn ? { warnSeconds } : {}),
        // The server's own port is the default there: sent only when another was entered.
        // A server reached by name has none: a target that does not route by name needs one.
        ...(routed ? (byName ? {} : { port: portNumber }) : otherPort ? { port: portNumber } : {}),
        ...(byName && nameAsked ? { route: { name: nameAsked } } : {}),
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
        if (refused.code === "ROUTE_NAME_TAKEN") {
          setNameOpen(true);
          setRecheck((n) => n + 1);
          setConfirming(false);
        }
        if (refused.code === "PORT_IN_USE") {
          setPortTaken(refused.error ?? t("servers.move.errors.PORT_IN_USE"));
          focusPort.current = true;
          setConfirming(false);
        }
        return;
      }
      toast.success(
        t("servers.move.started", {
          server: serverName,
          host: hostName(chosen, t),
        }),
      );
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
    move && MOVE_BUSY.has(move.state) ? t("servers.move.busy") : blocked ? t("servers.move.awaitingConfirm") : null;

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
          <div
            role="status"
            className="rounded-md border border-warning/40 bg-warning-muted p-3 text-sm text-foreground"
          >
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
              onChange={(id) => {
                setTarget(id);
                setNameOpen(false);
                setName(routeName ?? "");
                setPreview(null);
              }}
              label={t("servers.move.target")}
              disabled={disabled || blocked}
            />
          )}
        </div>

        {chosen && routed && answered && !shown && (
          <p role="alert" className="text-sm text-destructive">
            {t("servers.move.routing.previewFailed")}
          </p>
        )}

        {chosen && shown?.address.after && (
          <p data-testid="move-address" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
            {t("servers.move.routing.after", { address: shown.address.after })}
            {shown.address.before && shown.address.before !== shown.address.after
              ? ` ${t("servers.move.routing.stops", { old: shown.address.before })}`
              : ""}
          </p>
        )}

        {chosen && byName && (nameTaken || nameOpen) && (
          <div className="space-y-1">
            <p className="text-sm">
              {t("servers.move.routing.nameTaken", {
                name: routeName ?? "",
                host: hostName(chosen, t),
              })}
            </p>
            <RouteNameField
              id="move-route-name"
              projectKey={projectKey}
              hostId={chosen.id}
              name={name}
              onNameChange={setName}
              address={null}
              disabled={disabled || blocked}
              onStatusChange={setNameStatus}
            />
          </div>
        )}

        {chosen && routed && portAsked && (
          <p className="text-sm">
            {t(
              shown?.target.routing === "needs-update"
                ? "servers.move.routing.needsUpdate"
                : "servers.move.routing.noDomain",
              {
                host: hostName(chosen, t),
              },
            )}
          </p>
        )}

        {portAsked && (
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
                {routed ? t("servers.move.portHintRouted") : t("servers.move.portHint", { port: serverPort })}
              </p>
            </div>
          </div>
        )}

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
                {t("servers.move.warnSecondsHint", {
                  min: WARN_MIN,
                  max: WARN_MAX,
                })}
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
              {t("servers.move.dialogTitle", {
                server: serverName,
                host: hostName(chosen, t),
              })}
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
            {(routed ? portAsked : otherPort) && (
              <p className="text-foreground">
                {t("servers.move.dialogPort", {
                  host: hostName(chosen, t),
                  port: portNumber,
                })}
              </p>
            )}
            <p className="text-foreground">
              {warn ? t("servers.move.dialogWarn", { seconds: warnSeconds }) : t("servers.move.dialogNoWarn")}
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
