"use client";

import { useCallback, useRef, useState } from "react";
import { useEventStream } from "@/lib/hooks/use-event-stream";

export interface LogEntry {
  /** Stable for the life of the line, so the list renders only new lines */
  id: number;
  stream: "stdout" | "stderr";
  message: string;
  timestamp: string;
}

type IncomingLine = Omit<LogEntry, "id">;

interface UseServerLogsOptions {
  /** Set to false to disconnect. Default true. */
  enabled?: boolean;
  /**
   * The server is (or is about to be) producing output: keep the stream open
   * and reconnect when it drops. When false the log is read once: enough for
   * a server that is stopped or has crashed. Default true.
   */
  live?: boolean;
  /** Lines kept in memory, and asked for when connecting. Default 500. */
  maxLines?: number;
}

interface UseServerLogsResult {
  logs: LogEntry[];
  connected: boolean;
  /** No answer from the server yet since (re)connecting. */
  loading: boolean;
  /** Empties the view. Lines written from now on still appear. */
  clear: () => void;
  /** Reads the log again from the server. */
  reload: () => void;
}

function isLines(data: unknown): data is IncomingLine[] {
  return Array.isArray(data);
}

/**
 * A server's log, live.
 *
 * The server sends the end of the log once ("snapshot", which replaces what
 * is shown) and then batches of new lines ("lines"). Because every connection
 * starts with a snapshot, reconnecting can neither duplicate nor lose lines.
 */
export function useServerLogs(
  serverId: string | null,
  options: UseServerLogsOptions = {},
): UseServerLogsResult {
  const { enabled = true, live = true, maxLines = 500 } = options;

  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const nextId = useRef(0);

  const withIds = useCallback(
    (lines: IncomingLine[]): LogEntry[] =>
      lines.map((line) => ({ ...line, id: nextId.current++ })),
    [],
  );

  const onEvent = useCallback(
    (event: string, data: unknown) => {
      if (!isLines(data)) return;

      if (event === "snapshot") {
        setLoading(false);
        setLogs(withIds(data.slice(-maxLines)));
      } else if (event === "lines" && data.length > 0) {
        const added = withIds(data);
        setLogs((prev) => {
          const next = prev.concat(added);
          return next.length > maxLines ? next.slice(-maxLines) : next;
        });
      }
    },
    [maxLines, withIds],
  );

  const url =
    serverId && enabled ? `/api/servers/${serverId}/logs/stream?tail=${maxLines}` : null;

  // Nothing came back: stop saying "loading" (there may be no log to show).
  const onDown = useCallback(() => setLoading(false), []);

  const { connected, restart } = useEventStream(url, {
    events: ["snapshot", "lines"],
    onEvent,
    onDown,
    reconnect: live,
  });

  const clear = useCallback(() => setLogs([]), []);
  const reload = useCallback(() => {
    setLoading(true);
    restart();
  }, [restart]);

  return { logs, connected, loading, clear, reload };
}
