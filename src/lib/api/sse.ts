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
 *   - a client that reads slower than events come is not given more than a
 *     small queue plus a limited backlog; past that its stream ends, and its
 *     page connects again and starts fresh
 */

const HEARTBEAT_MS = 15_000;
/** What the stream itself queues for the client, in bytes. */
const QUEUE_BYTES = 64 * 1024;
/** Events held back beyond that queue for a slow client, at most, in bytes (unless a route says otherwise). */
const BACKLOG_BYTES = 1024 * 1024;
const TOO_SLOW = "The client reads too slowly";

function eventText(event: string | null, data: unknown): string {
  return `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
}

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

export interface SseOptions {
  /**
   * Events held back beyond the queue for a slow client, at most, in bytes.
   * A stream whose single events can be larger than the usual limit (a
   * runner's orders) needs room for its largest one.
   */
  backlogBytes?: number;
  /**
   * Whether the stream's user still has what its route let them in for (the
   * access to a server), read anew. The guards ask it again for as long as
   * the stream is open, and end it on a no. They ask for the account, and for
   * the permission of withPermission, by themselves.
   */
  allowed?: () => Promise<boolean>;
}

interface OpenStream {
  channel: SseChannel;
  allowed?: () => Promise<boolean>;
}

const streams = new WeakMap<Response, OpenStream>();

/** The stream sseResponse made of it; null for any other response. For the guards, which end it with its right. */
export function streamOf(response: Response): OpenStream | null {
  return streams.get(response) ?? null;
}

export function sseResponse(
  signal: AbortSignal,
  setup: (channel: SseChannel) => void | Promise<void>,
  options: SseOptions = {},
): Response {
  const backlogLimit = options.backlogBytes ?? BACKLOG_BYTES;
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const cleanups: (() => void)[] = [];
  // Events the client has no room for yet, oldest first.
  let backlog: Uint8Array[] = [];
  let backlogBytes = 0;

  const hasRoom = () => (controller?.desiredSize ?? 0) > 0;

  /** Moves held-back events into the stream while it has room (or all of them). */
  const flush = (all: boolean) => {
    if (!controller) return;
    try {
      while (backlog.length > 0 && (all || hasRoom())) {
        const chunk = backlog.shift()!;
        backlogBytes -= chunk.byteLength;
        controller.enqueue(chunk);
      }
    } catch {
      // the stream was torn down underneath us
    }
  };

  const write = (text: string) => {
    if (closed || !controller) return;
    const chunk = encoder.encode(text);
    if (backlog.length === 0 && hasRoom()) {
      try {
        controller.enqueue(chunk);
      } catch {
        // the stream was torn down underneath us
      }
      return;
    }
    backlog.push(chunk);
    backlogBytes += chunk.byteLength;
    if (backlogBytes > backlogLimit) tooSlow();
  };

  /**
   * The client fell too far behind: what was held back is dropped, a last
   * event says why, and the stream ends. The page connects again on its own.
   */
  const tooSlow = () => {
    backlog = [];
    backlogBytes = 0;
    try {
      controller?.enqueue(encoder.encode(eventText("end", { reason: TOO_SLOW })));
    } catch {
      // the stream was torn down underneath us
    }
    channel.close();
  };

  const channel: SseChannel = {
    get closed() {
      return closed;
    },
    send(event, data) {
      write(eventText(event, data));
    },
    close() {
      if (closed) return;
      // What was held back still goes out, ahead of the close, as before
      // (unless the client is gone anyway).
      if (signal.aborted) backlog = [];
      else flush(true);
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

  const stream = new ReadableStream<Uint8Array>(
    {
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
      pull() {
        // The client read something: pass on what waited for room.
        if (!closed) flush(false);
      },
      cancel() {
        channel.close();
      },
    },
    // Counted in bytes, so "room" means room for a few dozen KiB, not one event.
    { highWaterMark: QUEUE_BYTES, size: (chunk) => chunk.byteLength },
  );

  const response = new Response(stream, { headers: SSE_HEADERS });
  streams.set(response, { channel, allowed: options.allowed });
  return response;
}
