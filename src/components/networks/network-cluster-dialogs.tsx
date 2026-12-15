"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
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
import type { ClusterNodeView, ClusterView, RemovalView } from "@/lib/networks/cluster-types";
import { cn } from "@/lib/utils";
import { clusterRequest, withPort } from "./cluster-request";
import { PanelMachineNote } from "./panel-machine-note";

/**
 * The dialogs of a network's cluster (#63), all for who manages nodes. Each
 * says what stops before it does anything, and only starts the change: how
 * far it is stands in the tab.
 */

interface DialogProps {
  networkKey: string;
  view: ClusterView;
  onClose: () => void;
  /** Something was changed, or is being changed. */
  onChanged: () => void;
}

/** Sends once at a time, and drops an answer that comes after the dialog was closed. */
function useSend() {
  const { t } = useLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const send = async (
    path: string,
    body: Record<string, unknown>,
    done: (answer: Record<string, unknown>) => void,
    method?: "POST" | "PUT",
  ) => {
    setBusy(true);
    setError(null);
    const answer = await clusterRequest(path, body, t, method);
    if (answer.ok) done(answer.body);
    if (!open.current) return;
    setBusy(false);
    if (!answer.ok) setError(answer.text);
  };
  return { busy, error, send };
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-warning">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div className="min-w-0 space-y-1">{children}</div>
    </div>
  );
}

function Failure({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="text-sm text-destructive">
      {text}
    </p>
  ) : null;
}

/** Connects a node with the network's others: which CloudNets restart, and where the nodes reach each other. */
export function ConnectNodeDialog({ networkKey, view, node, onClose, onChanged }: DialogProps & { node: ClusterNodeView }) {
  const { t } = useLocale();
  const { busy, error, send } = useSend();
  const others = view.nodes.filter((n) => n.id !== node.id && !n.revoked && n.link !== "joining" && n.link !== "alone");
  const first = view.nodes.find((n) => n.first);
  // While nobody is in a cluster, the first one becomes a cluster's node along with this one.
  const both = others.length === 0 && first && first.id !== node.id;
  const involved = [...(others.length > 0 ? others : first ? [first] : []), node];
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("networkCluster.connect.title", { node: node.name })}</DialogTitle>
          <DialogDescription>{t("networkCluster.connect.description")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <Warning>
            <p className="font-medium">
              {both
                ? t("networkCluster.connect.restartBoth", { first: first.name, node: node.name })
                : t("networkCluster.connect.restartOne", { node: node.name })}
            </p>
            <p>{t("networkCluster.connect.statics")}</p>
          </Warning>
          {first && first.id !== node.id && others.length < 2 && node.link !== "apart" && (
            <p className="text-muted-foreground">{t("networkCluster.connect.tied", { first: first.name })}</p>
          )}
          {first && first.id !== node.id && node.link !== "apart" && (
            <p className="text-muted-foreground">{t("networkCluster.connect.tasks", { first: first.name, node: node.name })}</p>
          )}
          {node.link === "apart" && <p className="text-muted-foreground">{t("networkCluster.connect.apart", { node: node.name })}</p>}
          <div className="space-y-2">
            <p className="text-muted-foreground">{t("networkCluster.connect.reached")}</p>
            <dl className="space-y-1">
              {involved.map((one) => (
                <div key={one.id} className="flex flex-wrap justify-between gap-x-4">
                  <dt className="min-w-0 truncate font-medium">{one.name}</dt>
                  <dd className={cn("break-all font-mono text-xs leading-5", !one.endpoint && "text-destructive")}>
                    {one.endpoint ? withPort(one.endpoint.host, one.endpoint.port) : t("networkCluster.connect.notKnown")}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
          <PanelMachineNote nodes={involved} />
          <Failure text={error} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("networks.nodes.cancel")}
          </Button>
          <Button
            disabled={busy}
            onClick={() =>
              void send(`${networkKey}/nodes/${node.id}/connect`, { restart: true }, () => {
                toast.success(t("networkCluster.connect.started", { node: node.name }));
                onChanged();
                onClose();
              })
            }
          >
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("networkCluster.connect.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Sets where the other nodes reach this one, or leaves that to what the panel sees. */
export function NodeEndpointDialog({ networkKey, node, onClose, onChanged }: DialogProps & { node: ClusterNodeView }) {
  const { t } = useLocale();
  const { busy, error, send } = useSend();
  const [host, setHost] = useState(node.endpoint?.host ?? "");
  const [port, setPort] = useState(String(node.endpoint?.port ?? 51820));
  const portOk = /^\d{1,5}$/.test(port.trim()) && Number(port) >= 1 && Number(port) <= 65535;
  const save = (body: Record<string, unknown>) =>
    void send(
      `${networkKey}/nodes/${node.id}/endpoint`,
      body,
      (answer) => {
        toast.success(t(`networkCluster.endpoint.${answer.told === false ? "savedLater" : "saved"}`));
        onChanged();
        onClose();
      },
      "PUT",
    );
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("networkCluster.endpoint.title", { node: node.name })}</DialogTitle>
          <DialogDescription>{t("networkCluster.endpoint.description")}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && portOk && host.trim()) save({ host: host.trim(), port: Number(port) });
          }}
        >
          {node.local && <p className="text-sm text-warning">{t("nodes.local.cluster.endpoint")}</p>}
          <div className="space-y-1.5">
            <Label htmlFor="cluster-endpoint-host">{t("networkCluster.endpoint.host")}</Label>
            <Input
              id="cluster-endpoint-host"
              value={host}
              autoComplete="off"
              spellCheck={false}
              maxLength={45}
              aria-describedby="cluster-endpoint-host-hint"
              onChange={(e) => setHost(e.target.value)}
            />
            <p id="cluster-endpoint-host-hint" className="text-xs text-muted-foreground">
              {t("networkCluster.endpoint.hostHint")}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cluster-endpoint-port">{t("networkCluster.endpoint.port")}</Label>
            <Input
              id="cluster-endpoint-port"
              value={port}
              inputMode="numeric"
              autoComplete="off"
              maxLength={5}
              className="w-32"
              aria-invalid={!portOk}
              aria-describedby="cluster-endpoint-port-hint"
              onChange={(e) => setPort(e.target.value)}
            />
            <p id="cluster-endpoint-port-hint" className={cn("text-xs", portOk ? "text-muted-foreground" : "text-destructive")}>
              {t(portOk ? "networkCluster.endpoint.portHint" : "networkCluster.endpoint.portRule")}
            </p>
          </div>
          <Failure text={error} />
          <DialogFooter className="gap-2">
            {node.endpoint?.set && (
              <Button type="button" variant="ghost" disabled={busy} className="sm:mr-auto" onClick={() => save({ host: null })}>
                {t("networkCluster.endpoint.seen")}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onClose}>
              {t("networks.nodes.cancel")}
            </Button>
            <Button type="submit" disabled={busy || !portOk || !host.trim()}>
              {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t("networkCluster.endpoint.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Removes a node: what is on it, whether to wait for that, and what stays on its machine. */
export function RemoveNodeDialog({ networkKey, view, node, onClose, onChanged }: DialogProps & { node: ClusterNodeView }) {
  const { t } = useLocale();
  const { busy, error, send } = useSend();
  const [removal, setRemoval] = useState<RemovalView | null>(null);
  const [failed, setFailed] = useState(false);
  const [wait, setWait] = useState(true);
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    let mine = true;
    void (async () => {
      try {
        const res = await fetch(`/api/networks/${networkKey}/nodes/${node.id}/removal`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as RemovalView;
        if (mine) setRemoval(body);
      } catch {
        if (mine) setFailed(true);
      }
    })();
    return () => {
      mine = false;
    };
  }, [networkKey, node.id]);

  const known = failed || removal !== null;
  const running = removal?.services.some((s) => !s.stopped) ?? false;
  const waits = removal?.drains === true;
  const choose = (value: boolean) => {
    setWait(value);
    setArmed(false);
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("networkCluster.remove.title", { node: node.name })}</DialogTitle>
          <DialogDescription>{t("networkCluster.remove.description")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm" aria-busy={!known}>
          {!known && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
          {known && (!removal || !removal.known) && <p className="text-warning">{t("networkCluster.remove.notKnown")}</p>}
          {removal && (removal.services.length > 0 || removal.known) && (
            <div className="space-y-2">
              {removal.services.length === 0 ? (
                <p className="text-muted-foreground">{t("networkCluster.remove.noServices")}</p>
              ) : (
                <>
                  <p>{t("networkCluster.remove.services")}</p>
                  <ul className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border px-3 py-2">
                    {removal.services.map((service) => (
                      <li key={service.name} className="flex flex-wrap items-baseline gap-x-2">
                        <span className="min-w-0 break-all font-medium">{service.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {[service.static && t("networkCluster.remove.static"), service.stopped && t("networkCluster.remove.stopped")]
                            .filter(Boolean)
                            .join(", ")}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {removal.services.some((s) => s.static) && <p className="text-warning">{t("networkCluster.remove.statics")}</p>}
            </div>
          )}
          {waits && (
            <fieldset className="space-y-2">
              <legend className="sr-only">{t("networkCluster.remove.how")}</legend>
              {[true, false].map((value) => (
                <label
                  key={String(value)}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-md border px-3 py-2",
                    wait === value ? "border-brand/60 bg-brand-muted" : "border-border",
                  )}
                >
                  <input
                    type="radio"
                    name="cluster-remove-wait"
                    className="mt-1 accent-brand"
                    checked={wait === value}
                    onChange={() => choose(value)}
                  />
                  <span>
                    <span className="block font-medium">{t(`networkCluster.remove.${value ? "wait" : "noWait"}`)}</span>
                    <span className="block text-muted-foreground">{t(`networkCluster.remove.${value ? "waitHint" : "noWaitHint"}`)}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {removal && !waits && removal.online && running && <p className="text-warning">{t("networkCluster.remove.alone")}</p>}
          {removal && !removal.online && <p className="text-muted-foreground">{t("networkCluster.remove.offline")}</p>}
          {removal && removal.backups > 0 && <p className="text-warning">{t("networkBackups.leaving", { count: removal.backups })}</p>}
          {view.nodes.length === 1 && <p className="text-warning">{t("networkCluster.remove.onlyOne")}</p>}
          {armed && (
            <div className="flex animate-shake items-start gap-2 rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-destructive">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span role="alert">{t("networkCluster.remove.armed")}</span>
            </div>
          )}
          <Failure text={error} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("networks.nodes.cancel")}
          </Button>
          <Button
            variant="destructive"
            disabled={busy || !known}
            onClick={() => {
              if (!armed) return setArmed(true);
              void send(`${networkKey}/nodes/${node.id}/removal`, { action: "start", wait: waits && wait }, () => {
                toast.success(t("networkCluster.remove.started", { node: node.name }));
                onChanged();
                onClose();
              });
            }}
          >
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("networkCluster.remove.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Takes the one node left of a cluster back to 127.0.0.1: its CloudNet restarts. */
export function StandaloneDialog({ networkKey, node, onClose, onChanged }: DialogProps & { node: { id: string; name: string } }) {
  const { t } = useLocale();
  const { busy, error, send } = useSend();
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("networkCluster.standalone.title", { node: node.name })}</DialogTitle>
          <DialogDescription>{t("networkCluster.standalone.restart")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <p className="text-muted-foreground">{t("networkCluster.connect.statics")}</p>
          <Failure text={error} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("networks.nodes.cancel")}
          </Button>
          <Button
            disabled={busy}
            onClick={() =>
              void send(`${networkKey}/cluster`, { action: "standalone", restart: true }, () => {
                onChanged();
                onClose();
              })
            }
          >
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("networkCluster.standalone.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
