"use client";

import { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { LogsView, type LogLine } from "@/components/servers/logs-view";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { serviceHref } from "@/lib/networks/service-names";
import { cn } from "@/lib/utils";
import { serviceErrorText } from "./service-errors";
import { useNetworkService } from "./service-frame";

/**
 * The log of a service (#59): the last lines CloudNet keeps of it, read when
 * the tab opens and when the user asks, in the log view of the Docker
 * servers. The Console tab follows them live.
 */
export function ServiceLogs() {
  const { t } = useLocale();
  const { networkKey, service } = useNetworkService();
  const { name, uniqueId } = service;
  const [lines, setLines] = useState<string[] | null>(null);
  /** The body of the answer that refused them; null: none did. */
  const [problem, setProblem] = useState<{ body: Record<string, unknown> | null } | null>(null);
  const [asked, setAsked] = useState(0);
  const [answered, setAnswered] = useState(-1);
  const loading = uniqueId !== null && answered !== asked;

  useEffect(() => {
    // CloudNet does not know it now, so it has no lines of it.
    if (uniqueId === null) return;
    const gone = new AbortController();
    void (async () => {
      let body: Record<string, unknown> | null = null;
      let ok = false;
      try {
        const res = await fetch(`/api${serviceHref(networkKey, name)}/log`, { signal: gone.signal });
        ok = res.ok;
        body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      } catch {
        // Said below: the panel did not answer.
      }
      if (gone.signal.aborted) return;
      const said = ok && Array.isArray(body?.lines) ? body.lines.filter((v): v is string => typeof v === "string") : null;
      // What was read before stays when a new question fails.
      if (said) setLines(said);
      setProblem(said ? null : { body });
      setAnswered(asked);
    })();
    return () => gone.abort();
  }, [networkKey, name, uniqueId, asked]);

  const logs = useMemo<LogLine[]>(() => (lines ?? []).map((message, id) => ({ id, stream: "stdout", message })), [lines]);

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t("networkServices.logs.hint")}</p>
      {problem && (
        <p role="status" className="text-sm text-warning">
          {serviceErrorText(problem.body, t, t("networkServices.logs.failed"))}
        </p>
      )}
      <LogsView
        source={{
          logs,
          label: t("networkServices.logs.label", { name }),
          unread: lines === null && uniqueId !== null,
          empty: (loading || !problem) && (
            <span className="text-muted-foreground">{t(loading ? "servers.console.loadingLogs" : "networkServices.logs.none")}</span>
          ),
          actions: (
            <Button variant="ghost" size="sm" disabled={loading || uniqueId === null} onClick={() => setAsked((n) => n + 1)}>
              <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", loading && "animate-spin")} aria-hidden />
              {t("networkServices.logs.refresh")}
            </Button>
          ),
        }}
      />
    </div>
  );
}
