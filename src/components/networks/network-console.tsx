"use client";

import { memo, useLayoutEffect, useRef, useState } from "react";
import { Send, TerminalSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/context/locale-context";
import { useEventStream } from "@/lib/hooks/use-event-stream";
import type { ConsoleNoteId, DialogHintId } from "@/lib/networks/console-dialogs";
import { CONSOLE_LINES_MAX, newConsoleLines } from "@/lib/networks/console-text";
import { cn } from "@/lib/utils";

/**
 * The console of a network's CloudNet node (#57): its live log, and one
 * command line at a time.
 *
 * Everything shown here is text of CloudNet, of players or of plugins, or
 * what somebody typed: it is only ever a text child, never markup. Nothing
 * is sent but by Enter or the Send button: a paste of several lines keeps
 * the first one and says so, and a hint's commands only fill the input.
 *
 * The answers of commands come with the request that sent them: CloudNet
 * does not write them to its log, so the stream never repeats them.
 */

interface ConsoleNode {
  id: string;
  name: string;
  online: boolean;
}

/** Characters of a command, at most (the panel's CONSOLE_COMMAND_MAX). */
export const COMMAND_MAX = 1024;
/** Rows kept on the page. */
const ROWS_MAX = 1000;
/** Distance from the bottom (px) within which the view keeps following new output. */
const FOLLOW_THRESHOLD_PX = 50;
const HISTORY_KEY_PREFIX = "aethera:cloudnet-history:";
const HISTORY_MAX = 100;
const ERROR_TEXT_MAX = 500;

/** What CloudNet answers, word for word, to a command that only its own console takes. */
const CONSOLE_ONLY = "DriverCommandSource is not allowed to execute that command. Must be of type ConsoleCommandSource";

const HINT_TEXTS: Record<DialogHintId, string> = {
  "tasks-setup": "networkConsole.hints.tasksSetup",
  shutdown: "networkConsole.hints.shutdown",
  confirm: "networkConsole.hints.confirm",
};
const NOTE_TEXTS: Record<ConsoleNoteId, string> = {
  "create-many": "networkConsole.notes.createMany",
};
/** Why a command was not sent, by the answer's code (and reason). */
const ERROR_TEXTS: Record<string, string> = {
  "COMMAND_REFUSED:rest": "networkConsole.errors.rest",
  "COMMAND_REFUSED:lines": "networkConsole.errors.lines",
  COMMAND_INVALID: "networkConsole.errors.invalid",
  COMMAND_BUSY: "networkConsole.errors.busy",
  NODE_OFFLINE: "networkConsole.errors.offline",
  NODE_NOT_FOUND: "networkConsole.errors.nodeGone",
  RUNNER_TOO_OLD: "networkConsole.runnerTooOld",
  CLOUDNET_UNREACHABLE: "networkConsole.cloudnetAway",
  INTERNAL_ERROR: "networkConsole.errors.failed",
};
/** Why the console cannot be read, by the stream's code. Any other: "unreadable". */
const STATE_TEXTS: Record<string, string> = {
  HOST_UNREACHABLE: "networkConsole.offline",
  NODE_NOT_FOUND: "networkConsole.offline",
  CLOUDNET_UNREACHABLE: "networkConsole.cloudnetAway",
  RUNNER_TOO_OLD: "networkConsole.runnerTooOld",
};
/** In these states no command would reach CloudNet. */
const NO_INPUT = new Set(["HOST_UNREACHABLE", "NODE_NOT_FOUND", "RUNNER_TOO_OLD"]);
/** The answer says that the user may not use this console (any more). */
const NO_ACCESS = new Set(["NETWORK_NOT_FOUND", "NETWORK_FORBIDDEN"]);

type NewRow =
  | { kind: "log" | "echo" | "answer" | "gap" | "note" | "error"; text: string }
  | { kind: "hint"; text: string; suggestions: string[] };
type Row = NewRow & { id: number };

const ROW_CLASS: Record<Row["kind"], string> = {
  log: "text-muted-foreground",
  echo: "mt-1 text-brand",
  answer: "text-foreground",
  gap: "my-1 text-center text-xs text-warning",
  note: "font-sans text-xs text-warning",
  error: "font-sans text-xs text-destructive",
  hint: "my-1 font-sans text-sm text-foreground",
};

/** The level of a line of CloudNet's log: "[15.12 05:07:13.536] WARN : …". */
function levelClass(line: string): string | undefined {
  const level = /^\[[^\]]{1,32}\] ([A-Z]+)\s*:/.exec(line)?.[1];
  if (level === "WARN" || level === "WARNING") return "text-warning";
  if (level === "ERROR" || level === "SEVERE" || level === "FATAL") return "text-destructive";
  return undefined;
}

function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
}

/** The texts in a list; null for what is no list. */
function textsOf(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null;
}

/** The browser's storage, if it has one and lets us use it. */
function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readHistory(key: string): string[] {
  try {
    return textsOf(JSON.parse(storage()?.getItem(key) ?? "[]"))?.slice(-HISTORY_MAX) ?? [];
  } catch {
    return [];
  }
}

function writeHistory(key: string, history: string[]): void {
  try {
    storage()?.setItem(key, JSON.stringify(history));
  } catch {
    // Full, or not allowed: the history is this page's only.
  }
}

/** One row. Memoized: new output renders only the new rows. */
const ConsoleRow = memo(function ConsoleRow({ row, onInsert }: { row: Row; onInsert: (command: string) => void }) {
  const { t } = useLocale();
  return (
    <div className={cn("whitespace-pre-wrap break-all leading-5", ROW_CLASS[row.kind], row.kind === "log" && levelClass(row.text))}>
      {row.text}
      {row.kind === "hint" && row.suggestions.length > 0 && (
        <ul className="mt-1 space-y-1">
          {row.suggestions.map((command) => (
            <li key={command} className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-xs"
                aria-label={t("networkConsole.insertCommand", { command })}
                onClick={() => onInsert(command)}
              >
                {t("networkConsole.insert")}
              </Button>
              <code className="font-mono text-xs">{command}</code>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

export function NetworkConsole({ networkKey, nodes }: { networkKey: string; nodes: ConsoleNode[] }) {
  const { t } = useLocale();
  const [chosen, setChosen] = useState(() => (nodes.find((n) => n.online) ?? nodes[0])?.id);
  const [lost, setLost] = useState(false);
  const node = nodes.find((n) => n.id === chosen) ?? nodes[0];

  if (!node) {
    return (
      <EmptyState
        icon={<TerminalSquare className="h-6 w-6" />}
        title={t("networkConsole.noNodes")}
        description={t("networkConsole.noNodesHint")}
      />
    );
  }
  return (
    <div className="space-y-3">
      {nodes.length > 1 && (
        <div className="flex items-center gap-2">
          <label htmlFor="network-console-node" className="text-sm font-medium text-foreground">
            {t("networkConsole.node")}
          </label>
          <select
            id="network-console-node"
            className="h-10 rounded-md border border-input bg-card px-3 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25"
            value={node.id}
            onChange={(e) => setChosen(e.target.value)}
          >
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.online ? n.name : t("networkConsole.nodeOffline", { node: n.name })}
              </option>
            ))}
          </select>
        </div>
      )}
      {/* Another node's console starts empty. */}
      <NodeConsole key={node.id} networkKey={networkKey} node={node} lost={lost} onLost={() => setLost(true)} />
    </div>
  );
}

function NodeConsole({
  networkKey,
  node,
  lost,
  onLost,
}: {
  networkKey: string;
  node: ConsoleNode;
  /** The user may not use this network's console any more. */
  lost: boolean;
  onLost: () => void;
}) {
  const { t } = useLocale();
  const [rows, setRows] = useState<Row[]>([]);
  // The code of why the console cannot be read; null while it can.
  const [failure, setFailure] = useState<string | null>(node.online ? null : "HOST_UNREACHABLE");
  const [command, setCommand] = useState("");
  const [sending, setSending] = useState(false);
  const [pasted, setPasted] = useState<number | null>(null);
  const historyKey = `${HISTORY_KEY_PREFIX}${networkKey}`;
  const [history, setHistory] = useState<string[]>(() => readHistory(historyKey));
  // -1: a fresh command; otherwise the place in the history.
  const [historyAt, setHistoryAt] = useState(-1);

  const input = useRef<HTMLInputElement>(null);
  const view = useRef<HTMLDivElement>(null);
  // Follow new output only while the view is at the bottom, so scrolling up
  // to read something is not undone by the next line.
  const following = useRef(true);
  const rowId = useRef(0);
  /** The last log lines, to tell what a new snapshot brings. */
  const log = useRef<string[]>([]);
  /** A command is out: two quick presses of Enter are one. */
  const busy = useRef(false);

  const api = `/api/networks/${encodeURIComponent(networkKey)}/console`;

  function append(added: NewRow[]) {
    if (added.length === 0) return;
    const made = added.map((row): Row => ({ ...row, id: rowId.current++ }));
    setRows((before) => [...before, ...made].slice(-ROWS_MAX));
  }

  const { connected } = useEventStream(lost ? null : `${api}/stream?node=${encodeURIComponent(node.id)}`, {
    events: ["snapshot", "lines", "state", "end"],
    onEvent: (event, data) => {
      if (event === "snapshot" || event === "lines") {
        const lines = textsOf(field(data, "lines"));
        if (!lines) return;
        setFailure(null);
        if (lines.length === 0) return;
        // After a new connection the window comes whole: only what is new is added.
        const fresh = event === "snapshot" ? newConsoleLines(log.current, lines) : { added: lines, gap: field(data, "gap") === true };
        log.current = event === "snapshot" ? lines : [...log.current, ...lines].slice(-CONSOLE_LINES_MAX);
        append([
          ...(fresh.gap ? [{ kind: "gap" as const, text: t("networkConsole.gap") }] : []),
          ...fresh.added.map((text) => ({ kind: "log" as const, text })),
        ]);
      } else if (event === "state") {
        const reachable = field(data, "reachable");
        const code = field(data, "code");
        if (reachable === true) setFailure(null);
        else if (reachable === false) setFailure(typeof code === "string" ? code : "FAILED");
      } else if (event === "end" && field(data, "reason") === "access") {
        onLost();
      }
    },
  });

  // Keep the newest output in view, before the browser paints it.
  useLayoutEffect(() => {
    const el = view.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [rows]);

  // Stable, so that new output does not render the rows before it again.
  const [insert] = useState(() => (text: string) => {
    setCommand(text);
    setHistoryAt(-1);
    setPasted(null);
    input.current?.focus();
  });

  function remember(sent: string) {
    const next = (history.at(-1) === sent ? history : [...history, sent]).slice(-HISTORY_MAX);
    setHistory(next);
    writeHistory(historyKey, next);
  }

  /** What the panel answered to a command it took. */
  function showOutcome(body: unknown, sent: string) {
    const kind = field(body, "kind");
    const hint = field(body, "hint");
    const hintId = field(hint, "id");
    if (kind === "hint" && typeof hintId === "string" && Object.hasOwn(HINT_TEXTS, hintId)) {
      const text = t(HINT_TEXTS[hintId as DialogHintId]);
      return append([{ kind: "hint", text, suggestions: textsOf(field(hint, "suggestions")) ?? [] }]);
    }
    const lines = textsOf(field(body, "lines"));
    if (kind !== "lines" || !lines) return append([{ kind: "note", text: t("networkConsole.unknown") }]);
    if (lines.length === 0) {
      // CloudNet clears nothing for a command from outside; the view is ours.
      if (sent.toLowerCase() === "clear") return setRows([]);
      return append([{ kind: "note", text: t("networkConsole.noOutput") }]);
    }
    const added: NewRow[] = lines.map((text) => ({ kind: "answer", text }));
    if (lines.includes(CONSOLE_ONLY)) added.push({ kind: "note", text: t("networkConsole.consoleOnly") });
    const note = field(body, "note");
    if (typeof note === "string" && Object.hasOwn(NOTE_TEXTS, note)) {
      added.push({ kind: "note", text: t(NOTE_TEXTS[note as ConsoleNoteId]) });
    }
    append(added);
  }

  /** Why the panel did not take a command. */
  function showError(status: number, body: unknown) {
    const code = String(field(body, "code") ?? "");
    if (status === 401 || NO_ACCESS.has(code)) return onLost();
    const key = [`${code}:${String(field(body, "reason"))}`, code].find((k) => Object.hasOwn(ERROR_TEXTS, k));
    const said = field(body, "error");
    const text = key ? t(ERROR_TEXTS[key]) : typeof said === "string" && said ? said.slice(0, ERROR_TEXT_MAX) : t("networkConsole.errors.failed");
    append([{ kind: "error", text }]);
  }

  async function send() {
    const sent = command.trim();
    if (!sent || busy.current || !canSend) return;
    busy.current = true;
    setSending(true);
    setCommand("");
    setHistoryAt(-1);
    setPasted(null);
    remember(sent);
    following.current = true;
    append([{ kind: "echo", text: `> ${sent}` }]);
    try {
      const res = await fetch(api, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: node.id, command: sent }),
      });
      const body: unknown = await res.json().catch(() => null);
      if (res.ok) showOutcome(body, sent);
      else showError(res.status, body);
    } catch {
      append([{ kind: "error", text: t("networkConsole.errors.network") }]);
    } finally {
      busy.current = false;
      setSending(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowUp" && history.length > 0) {
      e.preventDefault();
      const at = historyAt === -1 ? history.length - 1 : Math.max(0, historyAt - 1);
      setHistoryAt(at);
      setCommand(history[at]);
    } else if (e.key === "ArrowDown" && historyAt !== -1) {
      e.preventDefault();
      const at = historyAt + 1 < history.length ? historyAt + 1 : -1;
      setHistoryAt(at);
      setCommand(at === -1 ? "" : history[at]);
    }
  }

  /**
   * Text of several lines that would go into the input: the browser would
   * join them into one command. Only the first line is taken, where the
   * cursor is, and nothing is sent.
   */
  function takeFirstLine(e: React.SyntheticEvent, text: string) {
    if (!/[\r\n\u2028\u2029]/.test(text)) return;
    e.preventDefault();
    const lines = text
      .split(/[\r\n\u2028\u2029]+/)
      .map((line) => line.trim())
      .filter(Boolean);
    const from = input.current?.selectionStart ?? command.length;
    const to = input.current?.selectionEnd ?? from;
    setCommand(`${command.slice(0, from)}${lines[0] ?? ""}${command.slice(to)}`.slice(0, COMMAND_MAX));
    setHistoryAt(-1);
    setPasted(lines.length > 1 ? lines.length : null);
  }

  const canSend = !lost && !(failure !== null && NO_INPUT.has(failure));
  const status = lost
    ? t("networkConsole.accessLost")
    : failure !== null
      ? t(Object.hasOwn(STATE_TEXTS, failure) ? STATE_TEXTS[failure] : "networkConsole.unreadable")
      : null;
  const live = connected && failure === null && !lost;

  return (
    <div className="flex h-[600px] flex-col gap-2">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className={cn("inline-flex h-2 w-2 shrink-0 rounded-full", live ? "bg-brand" : "bg-muted-foreground")} />
        {status ? (
          <span role="status" className="text-warning">
            {status}
          </span>
        ) : (
          <span>{t(live ? "networkConsole.live" : "networkConsole.connecting")}</span>
        )}
      </div>

      <div className="dark relative min-h-0 flex-1 rounded-lg border border-border bg-well text-foreground">
        <div
          ref={view}
          role="log"
          aria-label={t("networkConsole.log", { node: node.name })}
          tabIndex={0}
          onScroll={() => {
            const el = view.current;
            if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD_PX;
          }}
          className="h-full overflow-y-auto p-3 font-mono text-sm"
        >
          {rows.map((row) => (
            <ConsoleRow key={row.id} row={row} onInsert={insert} />
          ))}
        </div>
        {rows.length === 0 && (
          <p className="pointer-events-none absolute left-3 top-3 text-sm text-muted-foreground">{t("networkConsole.empty")}</p>
        )}
      </div>

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <Input
          ref={input}
          value={command}
          maxLength={COMMAND_MAX}
          aria-label={t("networkConsole.command")}
          placeholder={t("networkConsole.placeholder")}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="font-mono"
          disabled={!canSend}
          onChange={(e) => {
            setCommand(e.target.value);
            setHistoryAt(-1);
            setPasted(null);
          }}
          onKeyDown={handleKeyDown}
          onPaste={(e) => takeFirstLine(e, e.clipboardData.getData("text"))}
          onDrop={(e) => takeFirstLine(e, e.dataTransfer.getData("text"))}
        />
        <Button type="submit" size="icon" aria-label={t("networkConsole.send")} disabled={!canSend || sending || !command.trim()}>
          <Send className="h-4 w-4" />
        </Button>
      </form>
      {(pasted !== null || sending) && (
        <p role="status" className="text-xs text-muted-foreground">
          {pasted !== null ? t("networkConsole.pasteOneLine", { count: pasted }) : t("networkConsole.sending")}
        </p>
      )}
    </div>
  );
}
