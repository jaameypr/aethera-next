"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Route, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { routingCodeText, untilText } from "@/components/servers/routing-errors";
import { useLocale } from "@/context/locale-context";
import type { TFunction } from "@/lib/i18n";
import { formatBytes } from "@/lib/formatters";
import { networkErrorText } from "./error-text";
import { NodeCommand } from "./node-commands";

/** The network's hostname as GET /api/networks/<key>/local-route gives it. */
interface RouteView {
  reason: "no-domain" | "host-off" | null;
  domain: string | null;
  name: string | null;
  hostname: string | null;
  proxyProtocol: boolean;
  live: boolean | null;
  why: string | null;
}

interface Answer {
  /** null: the network has no node on the panel's machine (any more). */
  route: RouteView | null;
  /** Only for who manages nodes. */
  setup: {
    proxyPort: number;
    servicePorts: [number, number];
    memoryMaxMb: number;
    commands: string[];
    walls: { state: "kept" | "failed" | "unknown"; lostAt: number | null } | null;
  } | null;
  canChange: boolean;
}

/** The codes of this page with words of their own; every other one has them in the routing or the network pages. */
const CODES: Readonly<Record<string, string>> = {
  ROUTE_NAME_TAKEN: "nodes.local.route.taken",
  ROUTE_NAME_HELD: "nodes.local.route.held",
  ROUTING_OFF: "nodes.local.route.noDomain",
  LOCAL_HOST_OFF: "nodes.local.route.off",
  NO_LOCAL_NODE: "nodes.local.route.noNode",
};

function errorText(t: TFunction, body: Record<string, unknown>): string {
  const code = typeof body.code === "string" ? body.code : undefined;
  if (code && Object.hasOwn(CODES, code)) return t(CODES[code], { until: untilText(body.until) });
  return routingCodeText(t, code, body) ?? networkErrorText(body, t, t("nodes.local.route.saveFailed"));
}

/** Why the router does not pass the hostname on. */
function whyText(t: TFunction, why: string | null): string {
  if (why === "no-bridge") return t("nodes.local.route.noBridge");
  if (why === "name-twice") return t("nodes.local.route.nameTwice");
  return t("nodes.local.route.routerDown");
}

/** Whether the rules that keep CloudNet away from the panel are in place: loaded again every half minute, whoever took them away. */
function Walls({ walls }: { walls: NonNullable<Answer["setup"]>["walls"] }) {
  const { t, locale } = useLocale();
  const state = walls?.state ?? "unknown";
  const lostAt = walls?.lostAt ?? null;
  const fine = state === "kept" && lostAt === null;
  const Icon = fine ? ShieldCheck : ShieldAlert;
  const tone = fine ? "text-success" : state === "failed" ? "text-destructive" : "text-warning";
  return (
    <div role="status" className="flex items-start gap-2 text-sm" data-testid="local-node-walls">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone}`} aria-hidden />
      <div className="min-w-0 space-y-1">
        <p className={fine ? "text-muted-foreground" : undefined}>{t(`nodes.local.walls.${state}`)}</p>
        {lostAt !== null && (
          <p className="text-muted-foreground">
            {t("nodes.local.walls.lost", { time: new Date(lostAt * 1000).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) })}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The way of the players to a network whose node runs on the panel's own
 * machine (#64): a hostname the panel's router passes on to its proxy, set
 * here by who may, and what the proxy needs so that the router reaches it.
 * Beside it, for who manages nodes, whether CloudNet is still kept away from
 * the panel. `clustered`: the network has nodes on other machines too.
 */
export function LocalNodeCard({ networkKey, clustered = false }: { networkKey: string; clustered?: boolean }) {
  const { t } = useLocale();
  const id = useId();
  const [data, setData] = useState<Answer | null>(null);
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState("");
  const [proxy, setProxy] = useState(false);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const url = `/api/networks/${networkKey}/local-route`;

  /** Shows an answer; with `fields`, also in the form (a refresh leaves what is typed there). */
  const show = useCallback((answer: Answer, fields: boolean) => {
    setData(answer);
    setFailed(false);
    if (!fields) return;
    setName(answer.route?.name ?? "");
    setProxy(answer.route?.proxyProtocol ?? false);
  }, []);

  const load = useCallback(
    async (fields: boolean) => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const answer = (await res.json()) as Answer;
        if (mounted.current) show(answer, fields);
      } catch {
        if (mounted.current && fields) setFailed(true);
      }
    },
    [url, show],
  );

  useEffect(() => {
    mounted.current = true;
    void load(true);
    const timer = setInterval(() => void load(false), 30_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load]);

  const change = async (what: "save" | "remove") => {
    setBusy(what);
    setError(null);
    try {
      const res = await fetch(
        url,
        what === "remove"
          ? { method: "DELETE" }
          : {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ name, proxyProtocol: proxy }),
            },
      );
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setError(errorText(t, body));
        return;
      }
      const answer = body as unknown as Answer;
      show(answer, true);
      toast.success(
        what === "remove"
          ? t("nodes.local.route.removed")
          : t("nodes.local.route.saved", { hostname: answer.route?.hostname ?? "" }),
      );
    } catch {
      setError(t("nodes.local.route.saveFailed"));
    } finally {
      setBusy(null);
    }
  };

  if (failed && !data) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm text-destructive">
        <span>{t("nodes.local.route.loadFailed")}</span>
        <Button variant="outline" size="sm" onClick={() => void load(true)}>
          {t("nodes.local.route.retry")}
        </Button>
      </div>
    );
  }
  if (!data?.route) return null;
  const { route, setup, canChange } = data;
  const unchanged = name === (route.name ?? "") && proxy === route.proxyProtocol;

  return (
    <Card data-testid="local-node-card">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Route className="h-4 w-4 text-brand" aria-hidden />
          {t("nodes.local.route.title")}
        </CardTitle>
        <p className="text-sm text-muted-foreground">{t("nodes.local.route.intro")}</p>
      </CardHeader>
      <CardContent className="space-y-5">
        {route.reason && (
          <div className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <p>{route.reason === "host-off" ? t("nodes.local.route.hostOff") : t("nodes.local.route.noDomain")}</p>
          </div>
        )}

        {!route.reason &&
          (route.hostname ? (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 break-all font-mono text-sm font-medium">{route.hostname}</code>
                <StatusBadge variant={route.live ? "running" : route.live === false ? "stopped" : "default"}>
                  {route.live
                    ? t("nodes.local.route.live")
                    : route.live === false
                      ? t("nodes.local.route.notLive")
                      : t("nodes.local.route.unknown")}
                </StatusBadge>
              </div>
              {route.live === false && <p className="text-sm text-warning">{whyText(t, route.why)}</p>}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t("nodes.local.route.none")}</p>
          ))}

        {canChange && (!route.reason || route.name) && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void change("save");
            }}
          >
            {!route.reason && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-name`}>{t("nodes.local.route.name")}</Label>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <Input
                      id={`${id}-name`}
                      className="w-full font-mono sm:w-56"
                      value={name}
                      maxLength={63}
                      placeholder={networkKey}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-describedby={`${id}-name-hint`}
                      aria-invalid={error !== null}
                      onChange={(e) => {
                        setName(e.target.value);
                        setError(null);
                      }}
                    />
                    <span className="min-w-0 break-all font-mono text-sm text-muted-foreground">.{route.domain}</span>
                  </div>
                  <p id={`${id}-name-hint`} className="text-xs text-muted-foreground">
                    {t("nodes.local.route.nameHint")}
                  </p>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor={`${id}-proxy`}>{t("nodes.local.route.proxy")}</Label>
                    <p id={`${id}-proxy-hint`} className={proxy ? "text-xs text-warning" : "text-xs text-muted-foreground"}>
                      {proxy ? t("nodes.local.route.proxyWarning") : t("nodes.local.route.proxyHint")}
                    </p>
                  </div>
                  <Switch id={`${id}-proxy`} checked={proxy} onCheckedChange={setProxy} aria-describedby={`${id}-proxy-hint`} />
                </div>
              </>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {!route.reason && (
                <Button type="submit" size="sm" disabled={busy !== null || unchanged || name.trim() === ""}>
                  {busy === "save" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {t("nodes.local.route.save")}
                </Button>
              )}
              {route.name && (
                <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => void change("remove")}>
                  {busy === "remove" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {t("nodes.local.route.remove")}
                </Button>
              )}
            </div>
          </form>
        )}

        {setup && (
          <div className="space-y-3 border-t border-border pt-4">
            <p className="text-sm text-muted-foreground">
              {t("nodes.local.figures", {
                proxy: String(setup.proxyPort),
                from: String(setup.servicePorts[0]),
                to: String(setup.servicePorts[1]),
                memory: formatBytes(setup.memoryMaxMb * 1024 * 1024, 1),
              })}
            </p>
            <Walls walls={setup.walls} />
            {!route.reason && (
              <>
                <p className="text-sm font-medium">{t("nodes.local.route.setup")}</p>
                <p className="text-sm text-muted-foreground">{t("nodes.local.route.setupIntro")}</p>
                {clustered && <p className="text-sm text-warning">{t("nodes.local.route.setupCluster")}</p>}
                <NodeCommand label={t("nodes.local.route.setupPort")} command={setup.commands[0]} />
                <NodeCommand label={t("nodes.local.route.setupAddress")} command={setup.commands[1]} />
                <p className="text-sm text-muted-foreground">{t("nodes.local.route.setupAfter")}</p>
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
