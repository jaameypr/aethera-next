"use client";

import { memo, useState, useEffect, useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RefreshCw, Send } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useLocale } from "@/context/locale-context";
import { useServerLogs, type LogEntry } from "@/lib/hooks/use-server-logs";

interface ConsoleTabProps {
  serverId: string;
  projectKey: string;
  serverStatus: string;
  /** False while the server's node cannot be reached: no command is offered. */
  hostReachable?: boolean;
}

/** Distance from the bottom (px) within which the view keeps following new output. */
const FOLLOW_THRESHOLD_PX = 50;
const HISTORY_KEY_PREFIX = "aethera:console-history:";
const HISTORY_MAX = 20;

// Lightweight severity classifier for a single console line.
type Severity = "error" | "warn" | "trace" | "normal";

function classifyLine(message: string, stream: "stdout" | "stderr"): Severity {
  // Stack-trace continuation lines ("    at ...", "Caused by:", "\t...").
  if (/^\s+(at\s|\.{3}|Caused by:)/.test(message)) return "trace";
  if (/\b(ERROR|SEVERE|FATAL|Exception)\b/.test(message) || stream === "stderr") return "error";
  if (/\bWARN(ING)?\b/.test(message)) return "warn";
  return "normal";
}

const SEVERITY_CLASS: Record<Severity, string> = {
  error: "text-destructive border-l-2 border-destructive/60 pl-2 -ml-2",
  warn: "text-warning",
  trace: "text-muted-foreground",
  normal: "text-muted-foreground",
};

// Split a leading "[HH:MM:SS]" / "HH:MM:SS" timestamp so it can be dimmed.
function splitTimestamp(message: string): [string | null, string] {
  const m = message.match(/^(\[?\d{2}:\d{2}:\d{2}\]?)\s+([\s\S]*)$/);
  if (m) return [m[1], m[2]];
  return [null, message];
}

/** One console line. Memoized: new output renders only the new lines. */
const ConsoleLine = memo(function ConsoleLine({ line }: { line: LogEntry }) {
  const severity = classifyLine(line.message, line.stream);
  const [ts, rest] = splitTimestamp(line.message);
  return (
    <div className={cn("whitespace-pre-wrap break-all leading-5", SEVERITY_CLASS[severity])}>
      {ts && <span className="mr-2 text-muted-foreground">{ts}</span>}
      {rest}
    </div>
  );
});

export function ConsoleTab({ serverId, serverStatus, hostReachable }: ConsoleTabProps) {
  const { t } = useLocale();
  const [command, setCommand] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  // -1 = editing a fresh command; >=0 = browsing history from the newest end.
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [sentFlash, setSentFlash] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow new output only while the view is at the bottom, so scrolling up
  // to read something is not undone by the next line.
  const following = useRef(true);
  const away = hostReachable === false;
  const isRunning = serverStatus === "running";
  const canSend = isRunning && !away;
  const historyKey = `${HISTORY_KEY_PREFIX}${serverId}`;

  // The log arrives as a stream, line by line as the server writes it. It
  // stays connected while the server is starting, running or stopping; for a
  // stopped or crashed server the last output is read once.
  const {
    logs: lines,
    connected,
    loading,
    reload,
  } = useServerLogs(serverId, {
    live: serverStatus === "running" || serverStatus === "starting" || serverStatus === "stopping",
    maxLines: 500,
  });

  // Restore command history from localStorage on mount.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(historyKey);
      if (raw) setHistory(JSON.parse(raw) as string[]);
    } catch {
      // ignore unavailable/quota-exceeded storage
    }
  }, [historyKey]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    following.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD_PX;
  }

  // Keep the newest output in view, before the browser paints it.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  function pushHistory(cmd: string) {
    setHistory((prev) => {
      // Drop a duplicate of the immediately previous entry, cap at HISTORY_MAX.
      const deduped = prev[prev.length - 1] === cmd ? prev : [...prev, cmd];
      const next = deduped.slice(-HISTORY_MAX);
      try {
        localStorage.setItem(historyKey, JSON.stringify(next));
      } catch {
        // ignore unavailable/quota-exceeded storage
      }
      return next;
    });
  }

  // Browse the command history with ↑/↓ (newest at the end).
  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowUp") {
      if (history.length === 0) return;
      e.preventDefault();
      const idx = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
      setHistoryIdx(idx);
      setCommand(history[idx] ?? "");
    } else if (e.key === "ArrowDown") {
      if (historyIdx === -1) return;
      e.preventDefault();
      const idx = historyIdx + 1;
      if (idx >= history.length) {
        setHistoryIdx(-1);
        setCommand("");
      } else {
        setHistoryIdx(idx);
        setCommand(history[idx] ?? "");
      }
    }
  }

  async function handleSend() {
    const cmd = command.trim();
    if (!cmd || !canSend) return;
    setCommand("");
    setHistoryIdx(-1);
    pushHistory(cmd);
    try {
      const res = await fetch(`/api/servers/${serverId}/console`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: cmd }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        toast.error(body.error ?? t("servers.console.sendFailed"));
        return;
      }
      // Brief green border-flash to confirm the command was accepted.
      setSentFlash(true);
      setTimeout(() => setSentFlash(false), 350);
    } catch {
      toast.error(t("servers.console.networkError"));
    }
  }

  return (
    <div className="flex h-[600px] flex-col gap-2">
      {/* Toolbar */}
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          {/* Lit while the log is actually arriving live, not merely while the server runs. */}
          <span className="relative flex h-2 w-2">
            {connected && (
              <span className="absolute inline-flex h-full w-full animate-pulse-ring rounded-full bg-brand opacity-75" />
            )}
            <span
              className={cn(
                "relative inline-flex h-2 w-2 rounded-full",
                connected ? "bg-brand" : "bg-muted-foreground",
              )}
            />
          </span>
          {lines.length} {t("servers.console.lines")}
        </span>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            following.current = true;
            reload();
          }}
          disabled={loading}
        >
          <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", loading && "animate-spin")} />
          {t("servers.console.loadLogs")}
        </Button>
      </div>

      {/* Log output */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="dark flex-1 overflow-y-auto rounded-lg border border-border bg-well p-3 font-mono text-sm text-foreground"
      >
        {lines.length === 0 ? (
          <span className="text-muted-foreground">
            {loading ? t("servers.console.loadingLogs") : t("servers.console.noLogs")}
          </span>
        ) : (
          lines.map((line) => <ConsoleLine key={line.id} line={line} />)
        )}
      </div>

      {/* Command input */}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          handleSend();
        }}
      >
        <Input
          value={command}
          onChange={(e) => {
            setCommand(e.target.value);
            setHistoryIdx(-1);
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            away
              ? t("servers.hosts.noAction")
              : isRunning
                ? t("servers.console.placeholder")
                : t("servers.console.serverMustRun")
          }
          className={cn(
            "font-mono transition-colors duration-300",
            sentFlash && "border-brand ring-1 ring-brand",
          )}
          disabled={!canSend}
        />
        <Button
          type="submit"
          size="icon"
          disabled={!canSend || !command.trim()}
        >
          <Send className="h-4 w-4" />
        </Button>
      </form>
    </div>
  );
}
