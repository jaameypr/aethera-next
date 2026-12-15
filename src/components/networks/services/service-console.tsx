"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ConsoleView, type ConsoleEntry } from "@/components/servers/console-view";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { useEventStream } from "@/lib/hooks/use-event-stream";
import { CONSOLE_LINES_MAX, newConsoleLines } from "@/lib/networks/console-text";
import { serviceHref } from "@/lib/networks/service-names";
import type { StreamRefusal } from "@/lib/streams/event-stream";
import {
  CONSOLE_HISTORY_MAX,
  clearConsoleHistory,
  readConsoleHistory,
  writeConsoleHistory,
} from "@/lib/utils/console-history";
import { visibleText } from "@/lib/utils/visible-text";
import { networkErrorText } from "../error-text";
import { serviceErrorText } from "./service-errors";
import { useNetworkService } from "./service-frame";

/**
 * The console of a service of a CloudNet network (#59): the console view of
 * the Docker servers, with the service's own output and commands. It is not
 * the node's console (network-console.tsx): a line typed here goes to this
 * Minecraft server or proxy only.
 *
 * CloudNet answers nothing to a command: what comes of it is in the output,
 * a second later. So the command itself is shown there too.
 */

/** Characters of a command, at most (the panel's CONSOLE_COMMAND_MAX). */
export const COMMAND_MAX = 1024;
/** Lines kept on the page. */
const ROWS_MAX = 1000;
/** Failures with which no command would reach the service either. */
const NO_INPUT = new Set(["HOST_UNREACHABLE", "RUNNER_TOO_OLD"]);

/**
 * Why the output is not followed any more: this run of the service has
 * ended; the right or the login is gone; this tab was one too many; or the
 * panel refused the stream with this status.
 */
type Stopped =
  | { why: "gone"; run: string | null }
  | { why: "access" | "login" | "replaced" }
  | { why: "refused"; status: number };
const STOPPED_TEXTS: Record<Stopped["why"], string> = {
  gone: "networkServices.console.ended",
  access: "networkServices.accessLost",
  login: "networkServices.loginEnded",
  replaced: "networkServices.console.replaced",
  refused: "networkServices.console.refused",
};

function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
}

function textsOf(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null;
}

export function ServiceConsole({ userId }: { /** Whose command history it is. */ userId: string }) {
  const { t } = useLocale();
  const { networkKey, service, stale, refresh } = useNetworkService();
  const { name, uniqueId: run } = service;
  const [rows, setRows] = useState<ConsoleEntry[]>([]);
  /** The stream said something: the output so far, or why there is none. */
  const [heard, setHeard] = useState(false);
  // The code of why the output cannot be read; null while it can.
  const [failure, setFailure] = useState<string | null>(null);
  const [halt, setStopped] = useState<Stopped | null>(null);
  const historyKey = `${networkKey}/${name}`;
  const [history, setHistory] = useState<string[]>(() => readConsoleHistory(userId, historyKey));
  const rowId = useRef(0);
  /** The last lines of a run, to tell what a new snapshot brings. */
  const log = useRef<{ run: string | null; lines: string[] }>({ run: null, lines: [] });

  // What another user left in this tab goes.
  useEffect(() => clearConsoleHistory(userId), [userId]);

  const api = `/api${serviceHref(networkKey, name)}`;
  // A static service has a new run once CloudNet made it anew: that one is followed.
  const stopped = halt?.why === "gone" && halt.run !== run ? null : halt;

  /** Adds lines, and answers the id of the first one. */
  function append(added: Omit<ConsoleEntry, "id">[]): number {
    const first = rowId.current;
    rowId.current += added.length;
    const made = added.map((row, i) => ({ ...row, id: first + i }));
    if (made.length > 0) setRows((before) => [...before, ...made].slice(-ROWS_MAX));
    return first;
  }

  /** The panel says that this console is over. False: it does not. */
  function endedBy(status: number, code: unknown): boolean {
    if (status === 401) setStopped({ why: "login" });
    else if (code === "NETWORK_NOT_FOUND" || code === "NETWORK_FORBIDDEN") setStopped({ why: "access" });
    else if (code === "SERVICE_GONE") {
      setStopped({ why: "gone", run });
      // The page says what became of it.
      void refresh();
    } else return false;
    return true;
  }

  const { connected } = useEventStream(run !== null && stopped === null ? `${api}/stream?run=${encodeURIComponent(run)}` : null, {
    events: ["snapshot", "lines", "state", "end"],
    onEvent: (event, data) => {
      if (event === "snapshot" || event === "lines") {
        const lines = textsOf(field(data, "lines"));
        if (!lines) return;
        setHeard(true);
        setFailure(null);
        if (lines.length === 0) return;
        const before = log.current.run === run ? log.current.lines : [];
        // After a new connection the window comes whole: only what is new is added.
        const fresh = event === "snapshot" ? newConsoleLines(before, lines) : { added: lines, gap: field(data, "gap") === true };
        log.current = { run, lines: event === "snapshot" ? lines : [...before, ...lines].slice(-CONSOLE_LINES_MAX) };
        append([
          ...(fresh.gap ? [{ stream: "stdout" as const, note: "gap" as const, message: t("networkServices.console.gap") }] : []),
          ...fresh.added.map((message) => ({ stream: "stdout" as const, message })),
        ]);
      } else if (event === "state") {
        const code = field(data, "code");
        if (field(data, "reachable") === true) setFailure(null);
        else {
          setHeard(true);
          setFailure(typeof code === "string" ? code : "FAILED");
        }
      } else if (event === "end") {
        // For any other reason the stream connects again by itself, and the panel checks anew.
        const reason = field(data, "reason");
        if (reason === "gone") endedBy(404, "SERVICE_GONE");
        else if (reason === "access" || reason === "replaced") setStopped({ why: reason });
      }
    },
    onRefused: ({ status, code }: StreamRefusal) => {
      if (!endedBy(status, code)) setStopped({ why: "refused", status });
    },
  });

  const runs = service.listed && service.phase !== "stopped" && service.startedAt !== null;
  const away = stale || service.node?.connected === false || stopped !== null || (failure !== null && NO_INPUT.has(failure));

  async function send(command: string): Promise<boolean | "back"> {
    const echo = append([{ stream: "stdout", note: "echo", message: `> ${visibleText(command)}` }]);
    const refused = (text: string) => {
      setRows((before) => before.filter((row) => row.id !== echo));
      toast.error(text);
      return "back" as const;
    };
    let res: Response;
    try {
      res = await fetch(`${api}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command, run }),
      });
    } catch {
      return refused(t("networkServices.errors.network"));
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      endedBy(res.status, body?.code);
      // Not for the history: a refused command may have a password in it.
      return refused(serviceErrorText(body, t, t("networkServices.errors.failed")));
    }
    const kept = history.at(-1) === command ? history : [...history, command].slice(-CONSOLE_HISTORY_MAX);
    setHistory(kept);
    writeConsoleHistory(userId, historyKey, kept);
    if (body?.outcome !== "unknown") return true;
    toast.warning(t("networkServices.console.unknown", { name }));
    return false;
  }

  const status = stopped
    ? t(STOPPED_TEXTS[stopped.why], stopped.why === "refused" ? { status: stopped.status } : undefined)
    : failure !== null && networkErrorText({ code: failure }, t, t("networkServices.console.unreadable"));
  const canConnectAgain = stopped !== null && stopped.why !== "gone" && stopped.why !== "access";

  return (
    <ConsoleView
      source={{
        lines: rows,
        connected: connected && failure === null,
        loading: run !== null && stopped === null && !heard,
        notice: (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 pl-4 text-sm">
            <span role="status" className="text-warning">
              {status}
            </span>
            {canConnectAgain && (
              <Button type="button" variant="outline" size="sm" onClick={() => setStopped(null)}>
                {t("networkServices.console.connectAgain")}
              </Button>
            )}
          </div>
        ),
        canSend: runs && !away,
        placeholder: t(`networkServices.console.${!runs ? "stopped" : away ? "away" : "placeholder"}`),
        history,
        send,
        maxLength: COMMAND_MAX,
        onLinesDropped: (count) => toast.warning(t("networkServices.console.pasteOneLine", { count })),
        labels: {
          log: t("networkServices.console.log", { name }),
          command: t("networkServices.console.command", { name }),
          send: t("networkServices.console.send"),
        },
      }}
    />
  );
}
