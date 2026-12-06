/**
 * Reads an event stream (server-sent events) from a response, with two
 * clocks: the first line must come within `firstLineMs` (else the way between
 * holds the stream back, and long polling is used), and after that some byte
 * at least every `readTimeoutMs` (the panel sends a comment every 15 s).
 */

import { ORDER_MAX_CHARS } from "../protocol/messages";

export class StreamHeldBack extends Error {
  constructor() {
    super("The event stream's first line did not come through");
    this.name = "StreamHeldBack";
  }
}

export class StreamSilent extends Error {
  constructor() {
    super("The event stream went silent");
    this.name = "StreamSilent";
  }
}

/** An order is one line of the stream: as long as an order may be, and its event's name. */
const MAX_LINE = ORDER_MAX_CHARS + 64 * 1024;

export async function readEvents(
  res: Response,
  options: {
    firstLineMs: number;
    readTimeoutMs: number;
    signal: AbortSignal;
    onEvent(name: string, data: string): void | Promise<void>;
    /** The first line came through. */
    onFirstLine?(): void;
  },
): Promise<void> {
  if (!res.body) throw new StreamSilent();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawLine = false;
  let event = "message";
  let data: string[] = [];

  const stop = () => void reader.cancel().catch(() => {});
  options.signal.addEventListener("abort", stop);
  try {
    for (;;) {
      if (options.signal.aborted) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = sawLine ? options.readTimeoutMs : options.firstLineMs;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), wait);
      });
      const next = await Promise.race([reader.read(), timeout]);
      clearTimeout(timer);
      if (next === "timeout") {
        stop();
        throw sawLine ? new StreamSilent() : new StreamHeldBack();
      }
      if (next.done) return;
      buffer += decoder.decode(next.value, { stream: true });

      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (!sawLine) options.onFirstLine?.();
        sawLine = true;
        if (line === "") {
          if (data.length) await options.onEvent(event, data.join("\n"));
          event = "message";
          data = [];
        } else if (line.startsWith(":")) {
          // a comment: the panel's heartbeat
        } else if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
      if (buffer.length > MAX_LINE) {
        stop();
        throw new Error("A line of the event stream is too long");
      }
    }
  } finally {
    options.signal.removeEventListener("abort", stop);
  }
}
