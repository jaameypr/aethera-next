"use client";

import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RefreshCw, Send } from "lucide-react";
import { cn } from "@/lib/utils";
import { useLocale } from "@/context/locale-context";

/**
 * A Minecraft console: its output as it comes, and one command line. Where
 * the lines come from and where a command goes is its source's: the stream
 * of a Docker server (ConsoleTab), or a service of a CloudNet network (#59).
 *
 * Every line is a server's, a player's or a plugin's text: only ever a text
 * child, never markup.
 */

/** One line of the view. A LogEntry is one. */
export interface ConsoleEntry {
  /** Stable for the life of the line, so the view renders only new lines */
  id: number;
  stream: "stdout" | "stderr";
  message: string;
  /** Not of the log: lines that were missed, or the command that was sent. */
  note?: "gap" | "echo";
}

export interface ConsoleSource {
  lines: readonly ConsoleEntry[];
  /** The output is arriving live. */
  connected: boolean;
  loading: boolean;
  /** Reads the output again. Without it there is no such button. */
  reload?: () => void;
  /** Why the output stands still, with what can be done about it: in the button's place. */
  notice?: ReactNode;
  canSend: boolean;
  /** Says what to type, or why nothing can be typed. */
  placeholder: string;
  /** Commands given before, the oldest first, for the arrow keys. */
  history: readonly string[];
  /**
   * Gives the console a command and resolves to whether it was taken. The
   * source remembers it and says what went wrong. "back": it was not taken,
   * and goes back into the input.
   */
  send: (command: string) => Promise<boolean | "back">;
  /** Characters of a command, at most. */
  maxLength?: number;
  /** Text of several lines was about to go in, and only its first was taken. */
  onLinesDropped?: (count: number) => void;
  /** For a screen reader. */
  labels?: { log: string; command: string; send: string };
}

/** Distance from the bottom (px) within which the view keeps following new output. */
const FOLLOW_THRESHOLD_PX = 50;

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

const NOTE_CLASS: Record<NonNullable<ConsoleEntry["note"]>, string> = {
  gap: "my-1 text-center text-xs text-warning",
  echo: "mt-1 text-brand",
};

// Split a leading "[HH:MM:SS]" / "HH:MM:SS" timestamp so it can be dimmed.
function splitTimestamp(message: string): [string | null, string] {
  const m = message.match(/^(\[?\d{2}:\d{2}:\d{2}\]?)\s+([\s\S]*)$/);
  if (m) return [m[1], m[2]];
  return [null, message];
}

/** One console line. Memoized: new output renders only the new lines. */
const ConsoleLine = memo(function ConsoleLine({ line }: { line: ConsoleEntry }) {
  if (line.note) return <div className={cn("whitespace-pre-wrap break-all leading-5", NOTE_CLASS[line.note])}>{line.message}</div>;
  const severity = classifyLine(line.message, line.stream);
  const [ts, rest] = splitTimestamp(line.message);
  return (
    <div className={cn("whitespace-pre-wrap break-all leading-5", SEVERITY_CLASS[severity])}>
      {ts && <span className="mr-2 text-muted-foreground">{ts}</span>}
      {rest}
    </div>
  );
});

export function ConsoleView({ source }: { source: ConsoleSource }) {
  const { t } = useLocale();
  const { lines, connected, loading, reload, canSend, history, labels } = source;
  const [command, setCommand] = useState("");
  // -1 = editing a fresh command; >=0 = browsing history from the newest end.
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [sentFlash, setSentFlash] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow new output only while the view is at the bottom, so scrolling up
  // to read something is not undone by the next line.
  const following = useRef(true);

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

  /**
   * Text of several lines that would go into the input: the browser would
   * join them into one command. Only the first line is taken, where the
   * cursor is.
   */
  function takeFirstLine(e: React.SyntheticEvent<HTMLInputElement>, text: string) {
    if (!source.onLinesDropped || !/[\r\n\u2028\u2029]/.test(text)) return;
    e.preventDefault();
    const typed = text
      .split(/[\r\n\u2028\u2029]+/)
      .map((line) => line.trim())
      .filter(Boolean);
    const from = e.currentTarget.selectionStart ?? command.length;
    const to = e.currentTarget.selectionEnd ?? from;
    setCommand(`${command.slice(0, from)}${typed[0] ?? ""}${command.slice(to)}`.slice(0, source.maxLength));
    setHistoryIdx(-1);
    if (typed.length > 1) source.onLinesDropped(typed.length);
  }

  async function handleSend() {
    const cmd = command.trim();
    if (!cmd || !canSend) return;
    setCommand("");
    setHistoryIdx(-1);
    const taken = await source.send(cmd);
    if (taken === true) {
      // Brief green border-flash to confirm the command was accepted.
      setSentFlash(true);
      setTimeout(() => setSentFlash(false), 350);
    } else if (taken === "back") {
      // Unless something else was typed by now.
      setCommand((now) => (now === "" ? cmd : now));
    }
  }

  return (
    <div className="flex h-[600px] flex-col gap-2">
      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3">
        <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-sm text-muted-foreground">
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
          {lines.length} {t(lines.length === 1 ? "servers.console.line" : "servers.console.lines")}
        </span>
        {reload ? (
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
        ) : (
          source.notice
        )}
      </div>

      {/* Log output */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        {...(labels ? { role: "log", "aria-label": labels.log, tabIndex: 0 } : {})}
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
          onPaste={(e) => takeFirstLine(e, e.clipboardData.getData("text"))}
          onDrop={(e) => takeFirstLine(e, e.dataTransfer.getData("text"))}
          maxLength={source.maxLength}
          aria-label={labels?.command}
          placeholder={source.placeholder}
          className={cn(
            "font-mono transition-colors duration-300",
            sentFlash && "border-brand ring-1 ring-brand",
          )}
          disabled={!canSend}
        />
        <Button
          type="submit"
          size="icon"
          aria-label={labels?.send}
          disabled={!canSend || !command.trim()}
        >
          <Send className="h-4 w-4" />
        </Button>
      </form>
    </div>
  );
}
