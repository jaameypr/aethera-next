"use client";

import { memo, useMemo, useState, useRef, useLayoutEffect, type ReactNode } from "react";
import { ArrowDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useLocale } from "@/context/locale-context";

/**
 * The log of a Minecraft server or proxy, as text only. Where its lines come
 * from is its source's: the stream of a Docker server (ServerLogsTab), or a
 * service of a CloudNet network (#59).
 */

/** One line of the view. A LogEntry is one. */
export interface LogLine {
  /** Stable for the life of the line, so the list renders only new lines */
  id: number;
  stream: "stdout" | "stderr";
  message: string;
  /** None where the source does not tell it: the line may have its own in it. */
  timestamp?: string;
}

export interface LogsSource {
  logs: readonly LogLine[];
  /** New lines arrive live. undefined: they never do, and nothing says so. */
  connected?: boolean;
  /** Empties the view. Without it there is no such button. */
  clear?: () => void;
  /** The source tells what went to stdout and what to stderr: the view can show one alone. */
  hasStreams?: boolean;
  /** More for the toolbar, e.g. a button that reads the log again. */
  actions?: ReactNode;
  /** The lines were not read yet, so there is no count of them to show. */
  unread?: boolean;
  /** In place of the lines while there are none. */
  empty?: ReactNode;
  /** For a screen reader. */
  label?: string;
}

type StreamFilter = "all" | "stdout" | "stderr";

// Severity coloring for a single log line.
type Severity = "error" | "warn" | "trace" | "normal";

function classifyLine(message: string, stream: "stdout" | "stderr"): Severity {
  if (/^\s+(at\s|\.{3}|Caused by:)/.test(message)) return "trace";
  if (/\b(ERROR|SEVERE|FATAL|Exception)\b/.test(message) || stream === "stderr") return "error";
  if (/\bWARN(ING)?\b/.test(message)) return "warn";
  return "normal";
}

const SEVERITY_CLASS: Record<Severity, string> = {
  error: "text-destructive",
  warn: "text-warning",
  trace: "text-muted-foreground",
  normal: "text-muted-foreground",
};

/** One log line. Memoized: new output renders only the new lines. */
const LogRow = memo(function LogRow({ entry }: { entry: LogLine }) {
  const severity = classifyLine(entry.message, entry.stream);
  return (
    <div
      className={cn(
        "whitespace-pre-wrap break-all",
        SEVERITY_CLASS[severity],
        severity === "error" && "border-l-2 border-destructive/60 pl-2 -ml-1",
      )}
    >
      {entry.timestamp !== undefined && (
        <span className="mr-2 text-muted-foreground">
          {new Date(entry.timestamp).toLocaleTimeString()}
        </span>
      )}
      {entry.message}
    </div>
  );
});

export function LogsView({ source }: { source: LogsSource }) {
  const { t } = useLocale();
  const { logs, connected, clear, hasStreams = false, actions, unread = false, empty, label } = source;
  const [filter, setFilter] = useState<StreamFilter>("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(
    () => (filter === "all" ? logs : logs.filter((l) => l.stream === filter)),
    [logs, filter],
  );

  // Keep the newest output in view, before the browser paints it.
  useLayoutEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [filtered, autoScroll]);

  function handleScroll() {
    if (!scrollRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
    setAutoScroll(scrollHeight - scrollTop - clientHeight < 50);
  }

  const filters: { label: string; value: StreamFilter }[] = [
    { label: t("servers.logs.filterAll"), value: "all" },
    { label: "stdout", value: "stdout" },
    { label: "stderr", value: "stderr" },
  ];

  return (
    <div className="flex h-[600px] flex-col">
      {/* Toolbar */}
      <div className="flex items-center justify-between border-b border-border pb-2">
        <div className="flex items-center gap-2">
          {connected !== undefined && (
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
          )}
          <span className="text-sm text-muted-foreground">
            {!unread && t(filtered.length === 1 ? "servers.logs.linesOne" : "servers.logs.lines", { count: filtered.length })}
          </span>
          {autoScroll && connected && (
            <span className="text-xs font-medium text-brand">{t("servers.logs.following")}</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {hasStreams &&
            filters.map((f) => (
              <Button
                key={f.value}
                variant={filter === f.value ? "secondary" : "ghost"}
                size="sm"
                onClick={() => setFilter(f.value)}
              >
                {f.label}
              </Button>
            ))}
          {clear && (
            <Button variant="ghost" size="sm" onClick={clear}>
              {t("servers.logs.clear")}
            </Button>
          )}
          {actions}
        </div>
      </div>

      {/* Log output */}
      <div className="relative flex-1 overflow-hidden">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          {...(label ? { role: "log", "aria-label": label, tabIndex: 0 } : {})}
          className="dark h-full overflow-y-auto bg-well p-3 font-mono text-xs leading-5 text-foreground"
        >
          {logs.length === 0 && empty}
          {filtered.map((entry) => (
            <LogRow key={entry.id} entry={entry} />
          ))}
        </div>

        {/* Floating scroll-to-bottom button — only when scrolled up off the tail. */}
        {!autoScroll && (
          <button
            type="button"
            onClick={() => {
              setAutoScroll(true);
              scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight);
            }}
            className="absolute bottom-3 right-3 inline-flex animate-slide-up items-center gap-1.5 rounded-full border border-border bg-popover px-3 py-1.5 text-xs font-medium text-popover-foreground shadow-z3 transition-transform hover:-translate-y-0.5"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            {t("servers.logs.scrollToBottom")}
          </button>
        )}
      </div>
    </div>
  );
}
