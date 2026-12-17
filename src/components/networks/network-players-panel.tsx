"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle, ArrowRightLeft, Loader2, LogOut, RefreshCw, Search, UserX, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input, fieldClassName } from "@/components/ui/input";
import { useLocale } from "@/context/locale-context";
import type { NetworkPlayerState } from "@/lib/networks/state-types";
import { cn } from "@/lib/utils";
import { whenText } from "./diagram/texts";
import { networkErrorText } from "./error-text";

interface PlayersAnswer {
  bridge: boolean | null;
  stale: boolean;
  readAt: number | null;
  problem: string | null;
  players: NetworkPlayerState[] | null;
  online: number | null;
  servers: { name: string; task: string }[];
  canAct: boolean;
}

/** Rows drawn at first and per step: 500 players stay light, a search narrows the rest. */
const PAGE = 100;
/** A kick reason's length: the same as the protocol's KICK_REASON_MAX, which the browser need not carry. */
const KICK_REASON_MAX = 100;
/** How often the list is read again. */
const REFRESH_MS = 5_000;

/**
 * The Players tab (#62): who is online, with the proxy they came in through
 * and the server they are on, from the state the panel keeps. Who holds
 * network.players (`canAct`) can kick a player and send one to a server;
 * for a viewer those controls are not drawn, and the routes refuse them
 * anyway. Every name is shown as text.
 */
export function NetworkPlayersPanel({ networkKey }: { networkKey: string }) {
  const { t, locale } = useLocale();
  const router = useRouter();
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  });
  const mounted = useRef(true);
  const [data, setData] = useState<PlayersAnswer | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [late, setLate] = useState(false);
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [kicking, setKicking] = useState<NetworkPlayerState | null>(null);
  const [sending, setSending] = useState<NetworkPlayerState | null>(null);
  const [reason, setReason] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await fetch(`/api/networks/${networkKey}/players`, { cache: "no-store" });
        if (res.status === 404 && mounted.current) {
          routerRef.current.replace("/networks");
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as PlayersAnswer;
        if (!mounted.current) return;
        setData(body);
        setFailed(false);
        setLate(false);
      } catch {
        if (!mounted.current) return;
        if (quiet) setLate(true);
        else setFailed(true);
      } finally {
        if (mounted.current && !quiet) setLoading(false);
      }
    },
    [networkKey],
  );

  useEffect(() => {
    mounted.current = true;
    void load();
    const timer = setInterval(() => void load(true), REFRESH_MS);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load]);

  const players = useMemo(() => data?.players ?? [], [data]);
  const matching = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const sorted = [...players].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    if (!needle) return sorted;
    return sorted.filter((p) =>
      [p.name, p.proxy ?? "", p.server ?? ""].some((text) => text.toLowerCase().includes(needle)),
    );
  }, [players, query]);

  const closeDialogs = () => {
    setKicking(null);
    setSending(null);
    setProblem(null);
    setReason("");
  };

  /** Posts an order for a player; the list is read again whatever came of it. */
  const order = async (player: NetworkPlayerState, action: "kick" | "send", body: Record<string, string>, done: string) => {
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}/players/${player.uniqueId}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status === 404 && answer.code === "NETWORK_NOT_FOUND") {
          routerRef.current.replace("/networks");
          return;
        }
        // A player who left meanwhile, or a server that stopped: the list was old.
        if (res.status === 404 || res.status === 409) await load(true);
        const text =
          answer.code === "CLOUDNET_ANSWER"
            ? t("networkPlayers.errors.cloudnet")
            : networkErrorText(answer, t, t("networkPlayers.errors.generic"));
        setProblem(text);
        return;
      }
      const answer = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (answer?.outcome === "unknown") toast.warning(t("networkPlayers.unknownOutcome", { name: player.name }));
      else toast.success(done);
      closeDialogs();
      await load(true);
    } catch {
      setProblem(t("networkPlayers.errors.generic"));
    } finally {
      setBusy(false);
    }
  };

  const canAct = data?.canAct === true;
  const noBridge = data !== null && (data.bridge === false || data.players === null);
  const servers = data?.servers ?? [];
  // Who is on this list may have left long ago, and nothing can be sent: an open question cannot be answered either.
  const old = data?.stale === true;
  const stateProblem = data?.problem ? networkErrorText({ code: data.problem }, t, t("networkState.errors.failed")) : null;
  const oldText =
    old && (data.readAt ? t("networkPlayers.stale", { time: whenText(data.readAt, locale) }) : t("networkPlayers.notRead"));
  const online = data?.online ?? players.length;
  const visible = matching.slice(0, shown);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{t("networkPlayers.subtitle")}</p>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("mr-2 h-4 w-4", loading && "animate-spin")} />
          {t("networkPlayers.refresh")}
        </Button>
      </div>

      {failed && <p className="text-sm text-destructive">{t("networkPlayers.errors.load")}</p>}
      {!data && !failed && (
        <p role="status" className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
          {t("networkPlayers.loading")}
        </p>
      )}
      {late && !failed && (
        <p role="status" className="text-sm text-warning">
          {t("networkPlayers.refreshFailed")}
        </p>
      )}
      {data && !noBridge && (old || stateProblem) && (
        <div role="status" className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span>{[stateProblem, oldText].filter(Boolean).join(" ")}</span>
        </div>
      )}

      {noBridge && (
        <EmptyState
          icon={<Users className="h-6 w-6" />}
          title={data?.bridge === false ? t("networkPlayers.noBridge.title") : t("networkPlayers.unknown.title")}
          description={data?.bridge === false ? t("networkPlayers.noBridge.text") : (stateProblem ?? t("networkPlayers.unknown.text"))}
          className="py-10"
        />
      )}

      {data && !noBridge && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-0 flex-1 sm:max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setShown(PAGE);
                }}
                placeholder={t("networkPlayers.search")}
                aria-label={t("networkPlayers.search")}
                className="pl-9"
                maxLength={64}
              />
            </div>
            <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
              {query.trim()
                ? t("networkPlayers.matching", { shown: matching.length, total: players.length })
                : t("networkPlayers.online", { count: online })}
              {online > players.length && ` · ${t("networkPlayers.cut", { count: players.length })}`}
            </p>
          </div>

          {players.length === 0 && (
            <EmptyState
              icon={<Users className="h-6 w-6" />}
              title={t("networkPlayers.none")}
              description={t("networkPlayers.noneHint")}
              className="py-10"
            />
          )}
          {players.length > 0 && matching.length === 0 && (
            <p className="py-6 text-center text-sm text-muted-foreground">{t("networkPlayers.noMatch")}</p>
          )}

          {visible.length > 0 && (
            <Card>
              <div role="table" aria-label={t("networkPlayers.tableLabel")} className="divide-y divide-border">
                <div
                  role="row"
                  className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_auto] gap-4 px-4 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground sm:grid"
                >
                  <span role="columnheader">{t("networkPlayers.columns.player")}</span>
                  <span role="columnheader">{t("networkPlayers.columns.proxy")}</span>
                  <span role="columnheader">{t("networkPlayers.columns.server")}</span>
                  <span role="columnheader" className={cn(!canAct && "sr-only")}>
                    {t("networkPlayers.columns.actions")}
                  </span>
                </div>
                {visible.map((player) => (
                  <div
                    key={player.uniqueId}
                    role="row"
                    data-testid="network-player-row"
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-3 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_auto]"
                  >
                    <span role="cell" className="min-w-0 truncate font-medium" title={player.name}>
                      {player.name}
                    </span>
                    <span role="cell" className="order-3 col-span-2 flex min-w-0 gap-1 text-sm text-muted-foreground sm:order-none sm:col-span-1">
                      <span className="sm:hidden">{t("networkPlayers.columns.proxy")}:</span>
                      <span className="truncate">{player.proxy ?? "–"}</span>
                    </span>
                    <span role="cell" className="order-4 col-span-2 flex min-w-0 gap-1 text-sm text-muted-foreground sm:order-none sm:col-span-1">
                      <span className="sm:hidden">{t("networkPlayers.columns.server")}:</span>
                      <span className="truncate">{player.server ?? "–"}</span>
                    </span>
                    <span role="cell" className="flex items-center justify-end gap-1">
                      {canAct && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={old || servers.length === 0}
                            aria-label={t("networkPlayers.sendPlayer", { name: player.name })}
                            title={!old && servers.length === 0 ? t("networkPlayers.noServers") : t("networkPlayers.send")}
                            onClick={() => {
                              setProblem(null);
                              setTarget(servers.find((s) => s.name !== player.server)?.name ?? servers[0]?.name ?? "");
                              setSending(player);
                            }}
                          >
                            <ArrowRightLeft className="h-4 w-4 sm:mr-1" />
                            <span className="hidden sm:inline">{t("networkPlayers.send")}</span>
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={old}
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                            aria-label={t("networkPlayers.kickTitle", { name: player.name })}
                            title={t("networkPlayers.kick")}
                            onClick={() => {
                              setProblem(null);
                              setReason("");
                              setKicking(player);
                            }}
                          >
                            <LogOut className="h-4 w-4 sm:mr-1" />
                            <span className="hidden sm:inline">{t("networkPlayers.kick")}</span>
                          </Button>
                        </>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            </Card>
          )}

          {matching.length > visible.length && (
            <div className="flex justify-center">
              <Button variant="outline" size="sm" onClick={() => setShown((n) => n + PAGE)}>
                {t("networkPlayers.more", { count: matching.length - visible.length })}
              </Button>
            </div>
          )}
        </>
      )}

      {canAct && (
        <>
          <Dialog open={kicking !== null} onOpenChange={(next) => !next && !busy && closeDialogs()}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("networkPlayers.kickTitle", { name: kicking?.name ?? "" })}</DialogTitle>
                <DialogDescription>{t("networkPlayers.kickDesc")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <label htmlFor="network-player-reason" className="text-sm font-medium">
                  {t("networkPlayers.reason")}
                </label>
                <Input
                  id="network-player-reason"
                  value={reason}
                  maxLength={KICK_REASON_MAX}
                  autoComplete="off"
                  placeholder={t("networkPlayers.reasonPlaceholder")}
                  onChange={(e) => setReason(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && kicking && !busy && !old) {
                      e.preventDefault();
                      void order(kicking, "kick", { reason: reason.trim() }, t("networkPlayers.kicked", { name: kicking.name }));
                    }
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  {t("networkPlayers.reasonHint", { max: KICK_REASON_MAX })}
                </p>
              </div>
              {(problem || oldText) && (
                <p role="alert" className="text-sm text-destructive">
                  {problem || oldText}
                </p>
              )}
              <DialogFooter>
                <Button variant="outline" disabled={busy} onClick={closeDialogs}>
                  {t("networkPlayers.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  disabled={busy || old}
                  onClick={() =>
                    kicking && void order(kicking, "kick", { reason: reason.trim() }, t("networkPlayers.kicked", { name: kicking.name }))
                  }
                >
                  {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <UserX className="mr-1 h-4 w-4" />}
                  {t("networkPlayers.kick")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <Dialog open={sending !== null} onOpenChange={(next) => !next && !busy && closeDialogs()}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("networkPlayers.sendTitle", { name: sending?.name ?? "" })}</DialogTitle>
                <DialogDescription>{t("networkPlayers.sendDesc")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <label htmlFor="network-player-target" className="text-sm font-medium">
                  {t("networkPlayers.target")}
                </label>
                <select
                  id="network-player-target"
                  className={cn(fieldClassName, "pr-8")}
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  {servers.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name} ({s.task})
                    </option>
                  ))}
                </select>
              </div>
              {(problem || oldText) && (
                <p role="alert" className="text-sm text-destructive">
                  {problem || oldText}
                </p>
              )}
              <DialogFooter>
                <Button variant="outline" disabled={busy} onClick={closeDialogs}>
                  {t("networkPlayers.cancel")}
                </Button>
                <Button
                  disabled={busy || old || target === ""}
                  onClick={() =>
                    sending &&
                    void order(sending, "send", { target }, t("networkPlayers.sent", { name: sending.name, server: target }))
                  }
                >
                  {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ArrowRightLeft className="mr-1 h-4 w-4" />}
                  {t("networkPlayers.send")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  );
}
