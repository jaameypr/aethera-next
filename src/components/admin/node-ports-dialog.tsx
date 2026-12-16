"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Lock, Plus, X } from "lucide-react";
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
import type { TFunction } from "@/lib/i18n/index";

type Proto = "tcp" | "udp";

export interface PortListView {
  opened: { port: number; proto: Proto }[];
  fixed: { port: number; proto: Proto; reason: "ssh" | "proxy" }[];
  /** The node on the panel's own machine: nothing is opened or closed there from the panel. */
  local?: { proxyPort: number; servicePorts: [number, number]; proxyAddress: string | null; outside: number[] };
}

/** Ports the panel does not open on a CloudNet node: CloudNet's own and WireGuard's (and all below 1024). */
const RESERVED = new Set([1410, 2812, 51820]);

/** The codes the panel answers a port change with, each with its own text. */
const ERROR_CODES = new Set([
  "RESERVED_PORT",
  "FIXED_PORT",
  "NOT_OPENED",
  "TOO_MANY_PORTS",
  "HELPER_UNREACHABLE",
  "HELPER_BUSY",
  "HOST_UNREACHABLE",
  "WRONG_ROLE",
  "OPEN_OUTSIDE_PANEL",
  "FIREWALL_NOT_OURS",
  "BUSY",
]);

/** Why a port is refused before it is sent, or null. */
export function portProblem(value: string, t: TFunction): string | null {
  if (!/^\d{1,5}$/.test(value.trim())) return t("admin.nodes.ports.range");
  const port = Number(value.trim());
  if (port < 1024 || port > 65535) return t("admin.nodes.ports.range");
  if (RESERVED.has(port)) return t("admin.nodes.ports.reserved");
  return null;
}

interface Failure {
  error?: string;
  code?: string;
  outcome?: "unknown";
  ports?: PortListView | null;
}

/** The text for a failed answer: its code's own, else the panel's text, else `fallback`. */
export function portFailureText(body: Failure, t: TFunction, fallback: string): string {
  if (body.outcome === "unknown") return t("admin.nodes.ports.errors.unknown");
  if (body.code && ERROR_CODES.has(body.code)) return t(`admin.nodes.ports.errors.${body.code}`);
  return body.error || fallback;
}

/** What CloudNet uses on the panel's own machine, whose firewall the panel leaves to its owner. */
function LocalPorts({ local }: { local: NonNullable<PortListView["local"]> }) {
  const { t } = useLocale();
  const [from, to] = local.servicePorts;
  const rows = [
    [String(local.proxyPort), t("nodes.local.ports.proxy")],
    [`${from}–${to}`, t("nodes.local.ports.services")],
  ];
  return (
    <div className="space-y-3 text-sm">
      <p>{t("nodes.local.ports.notOurs")}</p>
      <ul className="divide-y divide-border rounded-md border border-border" aria-label={t("admin.nodes.ports.title")}>
        {rows.map(([ports, text]) => (
          <li key={ports} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <span className="font-mono">{ports}</span>
            <span className="text-muted-foreground">{text}</span>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground">
        {local.proxyAddress
          ? t("nodes.local.ports.address", { address: `${local.proxyAddress}:${local.proxyPort}` })
          : t("nodes.local.ports.noAddress")}
      </p>
      {local.outside.length > 0 && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-foreground"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <span>{t("nodes.local.ports.outside", { ports: local.outside.join(", "), from, to })}</span>
        </div>
      )}
    </div>
  );
}

/**
 * The ports of a CloudNet node: those that stay open (SSH's, the proxy's),
 * and those opened from the panel, each of which can be closed here. A port
 * is opened with the form; the panel's own reserved ports are refused before
 * it is asked.
 */
export function NodePortsDialog({
  node,
  onClose,
  portsUrl,
}: {
  node: { id: string; name: string } | null;
  onClose: () => void;
  /** Where the node's ports are asked and changed; the admin route of the node by default. */
  portsUrl?: string;
}) {
  const { t } = useLocale();
  const [list, setList] = useState<PortListView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [port, setPort] = useState("");
  const [proto, setProto] = useState<Proto>("tcp");
  const [busy, setBusy] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const url = node ? (portsUrl ?? `/api/nodes/${node.id}/ports`) : null;
  // Ends with the dialog (or its node): a read still in the node's line would count toward its cap.
  const life = useRef<AbortController | null>(null);

  /**
   * Reads the list. After a change (`keepError`), a failure leaves the
   * change's message as it is: that one says what may have happened.
   */
  const load = useCallback(
    async (keepError = false) => {
      if (!url) return;
      const signal = life.current?.signal;
      setLoading(true);
      try {
        const res = await fetch(url, { signal });
        const body = (await res.json().catch(() => ({}))) as PortListView & Failure;
        if (signal?.aborted) return;
        if (!res.ok) {
          if (!keepError) setError(portFailureText(body, t, t("admin.nodes.ports.errors.load")));
          return;
        }
        setList(body);
      } catch {
        if (signal?.aborted) return;
        if (!keepError) setError(t("admin.nodes.ports.errors.load"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [url, t],
  );

  useEffect(() => {
    if (!node) {
      setList(null);
      setError(null);
      setPort("");
      setProto("tcp");
      setChecked(false);
      life.current = null;
      return;
    }
    const controller = new AbortController();
    life.current = controller;
    void load();
    return () => controller.abort();
  }, [node, load]);

  const problem = portProblem(port, t);

  /** Opens or closes a port; on an unknown outcome shows what the node said when asked again. */
  const change = async (method: "POST" | "DELETE", spec: { port: number; proto: Proto }) => {
    if (!url) return;
    setBusy(`${method} ${spec.port}/${spec.proto}`);
    setError(null);
    try {
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(spec),
      });
      const body = (await res.json().catch(() => ({}))) as PortListView & Failure;
      if (!res.ok) {
        setError(portFailureText(body, t, t("admin.nodes.ports.errors.change")));
        // What the node says now: the answer's, or asked again.
        if (body.outcome === "unknown" && body.ports) setList(body.ports);
        else void load(true);
        return;
      }
      setList(body);
      if (method === "POST") {
        setPort("");
        setChecked(false);
        toast.success(t("admin.nodes.ports.opened", { port: `${spec.port}/${spec.proto}` }));
      } else {
        toast.success(t("admin.nodes.ports.closed", { port: `${spec.port}/${spec.proto}` }));
      }
    } catch {
      setError(t("admin.nodes.ports.errors.change"));
      void load(true);
    } finally {
      setBusy(null);
    }
  };

  const open = () => {
    setChecked(true);
    if (problem) return;
    void change("POST", { port: Number(port.trim()), proto });
  };

  return (
    <Dialog open={!!node} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("admin.nodes.ports.title")}</DialogTitle>
          <DialogDescription>
            {t(list?.local ? "nodes.local.ports.description" : "admin.nodes.ports.description", { name: node?.name ?? "" })}
          </DialogDescription>
        </DialogHeader>

        {loading && !list && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("admin.nodes.ports.loading")}
          </p>
        )}

        {list?.local && <LocalPorts local={list.local} />}
        {list && !list.local && (
          <ul className="divide-y divide-border rounded-md border border-border text-sm" aria-label={t("admin.nodes.ports.title")}>
            {list.fixed.map((p) => (
              <li key={`f-${p.port}/${p.proto}`} className="flex items-center gap-3 px-3 py-2">
                <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="font-mono">
                  {p.port}/{p.proto}
                </span>
                <span className="text-muted-foreground">
                  {p.reason === "ssh" ? t("admin.nodes.ports.fixedSsh") : t("admin.nodes.ports.fixedProxy")}
                </span>
              </li>
            ))}
            {list.opened.map((p) => {
              const key = `${p.port}/${p.proto}`;
              return (
                <li key={`o-${key}`} className="flex items-center gap-3 px-3 py-2">
                  <span className="w-4" />
                  <span className="font-mono">{key}</span>
                  <span className="flex-1 text-muted-foreground">{t("admin.nodes.ports.fromPanel")}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`${t("admin.nodes.ports.close")} ${key}`}
                    disabled={busy !== null}
                    onClick={() => void change("DELETE", p)}
                  >
                    {busy === `DELETE ${key}` ? (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    ) : (
                      <X className="mr-1 h-4 w-4" />
                    )}
                    {t("admin.nodes.ports.close")}
                  </Button>
                </li>
              );
            })}
            {list.opened.length === 0 && (
              <li className="px-3 py-2 text-muted-foreground">{t("admin.nodes.ports.none")}</li>
            )}
          </ul>
        )}

        {!list?.local && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy === null) open();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="node-port">{t("admin.nodes.ports.port")}</Label>
              <Input
                id="node-port"
                inputMode="numeric"
                autoComplete="off"
                className="w-32"
                value={port}
                maxLength={5}
                placeholder="25570"
                onChange={(e) => setPort(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="node-port-proto">{t("admin.nodes.ports.proto")}</Label>
              <select
                id="node-port-proto"
                className="block h-10 rounded-md border border-input bg-card px-3 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25"
                value={proto}
                onChange={(e) => setProto(e.target.value === "udp" ? "udp" : "tcp")}
              >
                <option value="tcp">TCP</option>
                <option value="udp">UDP</option>
              </select>
            </div>
            <Button type="submit" disabled={busy !== null || !port.trim()}>
              {busy?.startsWith("POST") ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Plus className="mr-1 h-4 w-4" />}
              {t("admin.nodes.ports.add")}
            </Button>
          </form>
        )}
        {checked && problem && <p className="text-sm text-destructive">{problem}</p>}

        {error && (
          <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="flex-1">{error}</span>
            {!list && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => {
                  setError(null);
                  void load();
                }}
              >
                {loading && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                {t("admin.nodes.ports.retry")}
              </Button>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("admin.nodes.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
