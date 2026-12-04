/**
 * Server-sent events, with the parts every stream route needs and that are
 * easy to get wrong one route at a time:
 *
 *   - cleanup runs exactly once, whether the client leaves, the route closes
 *     the stream, or the client was already gone before setup finished
 *   - writing to or closing a stream that is already closed is a no-op
 *   - a comment line every few seconds keeps proxies from dropping a quiet
 *     connection, and makes a dead one fail so the client reconnects
 *   - headers that stop proxies from buffering or compressing the stream
 */

const HEARTBEAT_MS = 15_000;

export interface SseChannel {
  /** Sends an event. Without a name it is the default "message" event. */
  send(event: string | null, data: unknown): void;
  /** Ends the stream. Safe to call more than once. */
  close(): void;
  readonly closed: boolean;
  /**
   * Registers cleanup, run once when the stream ends for any reason. If it
   * has already ended, the cleanup runs immediately.
   */
  onClose(cleanup: () => void): void;
}

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

export function sseResponse(
  signal: AbortSignal,
  setup: (channel: SseChannel) => void | Promise<void>,
): Response {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const cleanups: (() => void)[] = [];

  const write = (text: string) => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(text));
    } catch {
      // the stream was torn down underneath us
    }
  };

  const channel: SseChannel = {
    get closed() {
      return closed;
    },
    send(event, data) {
      write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      signal.removeEventListener("abort", channel.close);
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch (err) {
          console.warn("[sse] Cleanup failed:", err);
        }
      }
      try {
        controller?.close();
      } catch {
        // already closed by the runtime
      }
    },
    onClose(cleanup) {
      if (closed) {
        try {
          cleanup();
        } catch (err) {
          console.warn("[sse] Cleanup failed:", err);
        }
        return;
      }
      cleanups.push(cleanup);
    },
  };

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;

      if (signal.aborted) {
        channel.close();
        return;
      }
      signal.addEventListener("abort", channel.close);

      write(": connected\n\n");
      heartbeat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);

      // Not awaited: the response starts at once, setup continues behind it.
      Promise.resolve()
        .then(() => setup(channel))
        .catch((err) => {
          console.warn("[sse] Stream setup failed:", err);
          channel.send("end", { reason: err instanceof Error ? err.message : "stream failed" });
          channel.close();
        });
    },
    cancel() {
      channel.close();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
