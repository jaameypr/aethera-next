import { StringDecoder } from "node:string_decoder";
import type { DockerClient } from "./docker-client";
import { LOG_LINE_MAX_CHARS } from "../limits";

/**
 * Reading a container's log as it is written.
 *
 * The orchestrator library has a log stream too, but it re-opens the log by
 * itself when the connection ends, asking Docker for "nothing from the past".
 * A server that crashes is back up within a second, so everything it wrote
 * until the re-open was missing from the view. Here the end of the connection
 * is reported instead; the viewer then reads the log again from its end and
 * replaces what it shows, which leaves neither a gap nor repeated lines.
 */

export interface LogLine {
  stream: "stdout" | "stderr";
  message: string;
  /** ISO time Docker recorded for the line */
  timestamp: string;
}

type StreamName = LogLine["stream"];

const HEADER_BYTES = 8;
const STREAM_BY_TYPE: Record<number, StreamName | undefined> = { 1: "stdout", 2: "stderr" };

/** Docker writes nanoseconds; a JavaScript date holds milliseconds. */
function toIsoTime(raw: string): string | null {
  const match = raw.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/,
  );
  if (!match) return null;

  const millis = (match[2] ?? "").slice(0, 3).padEnd(3, "0");
  const date = new Date(`${match[1]}.${millis}${match[3]}`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

interface OpenLine {
  text: string;
  timestamp: string | null;
  decoder: StringDecoder;
  /** The line was cut at LOG_LINE_MAX_CHARS: its rest is dropped until it ends. */
  dropping: boolean;
}

/** What a cut line ends with. */
const CUT_MARK = " […]";

/**
 * Turns Docker's log stream into lines.
 *
 * The stream is a sequence of frames, `[type, 0, 0, 0, length]` followed by
 * the text of one log entry with its time in front. An entry is normally one
 * line; a line longer than 16 KB comes as several entries, of which only the
 * last ends with a line break.
 */
export function createLogDecoder(onLine: (line: LogLine) => void) {
  let buffer: Buffer = Buffer.alloc(0);
  const open: Record<StreamName, OpenLine> = {
    stdout: { text: "", timestamp: null, decoder: new StringDecoder("utf8"), dropping: false },
    stderr: { text: "", timestamp: null, decoder: new StringDecoder("utf8"), dropping: false },
  };

  function emit(stream: StreamName, text: string, timestamp: string | null): void {
    let message = text.endsWith("\r") ? text.slice(0, -1) : text;
    if (message.length > LOG_LINE_MAX_CHARS) {
      message = `${message.slice(0, LOG_LINE_MAX_CHARS)}${CUT_MARK}`;
    }
    if (message.length === 0) return;
    onLine({ stream, message, timestamp: timestamp ?? new Date().toISOString() });
  }

  function readEntry(stream: StreamName, payload: Buffer): void {
    const line = open[stream];

    // "<time> <text>": the time is plain ASCII, the text may be cut anywhere,
    // even inside a character, so it goes through the stream's own decoder.
    let entryTime: string | null = null;
    let body = payload;
    const space = payload.indexOf(0x20);
    if (space > 0) {
      entryTime = toIsoTime(payload.toString("latin1", 0, space));
      if (entryTime) body = payload.subarray(space + 1);
    }

    if (line.text === "") line.timestamp = entryTime;
    line.text += line.decoder.write(body);

    let lineBreak = line.text.indexOf("\n");
    while (lineBreak !== -1) {
      // The rest of a line that was cut already is not handed out again.
      if (!line.dropping) emit(stream, line.text.slice(0, lineBreak), line.timestamp);
      line.dropping = false;
      line.text = line.text.slice(lineBreak + 1);
      line.timestamp = entryTime;
      lineBreak = line.text.indexOf("\n");
    }

    // A line that does not end is not held beyond the limit: what it has so
    // far goes out cut and marked, the rest of it is dropped.
    if (line.dropping) {
      line.text = "";
    } else if (line.text.length > LOG_LINE_MAX_CHARS) {
      emit(stream, line.text, line.timestamp);
      line.text = "";
      line.dropping = true;
    }
  }

  return {
    push(chunk: Buffer): void {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

      let offset = 0;
      while (offset + HEADER_BYTES <= buffer.length) {
        const length = buffer.readUInt32BE(offset + 4);
        const end = offset + HEADER_BYTES + length;
        if (end > buffer.length) break; // the rest of this frame is still to come

        const stream = STREAM_BY_TYPE[buffer[offset]];
        if (stream) readEntry(stream, buffer.subarray(offset + HEADER_BYTES, end));
        offset = end;
      }
      buffer = buffer.subarray(offset);
    },

    /** Hands out lines that were never ended, e.g. a prompt. Call when the log ends. */
    flush(): void {
      for (const stream of ["stdout", "stderr"] as const) {
        const line = open[stream];
        emit(stream, line.text + line.decoder.end(), line.timestamp);
        line.text = "";
      }
    },
  };
}

export interface LogFollower {
  /** Stops reading. `onEnd` is not called for an end the caller asked for. */
  stop(): void;
}

/**
 * Follows a container's log, starting with its last `tail` lines.
 *
 * `onEnd` runs once when Docker ends the stream: the container stopped or was
 * restarted, or the connection broke. Nothing is re-opened here.
 * Rejects if the log cannot be opened (e.g. the container does not exist).
 */
export async function followContainerLog(
  docker: DockerClient,
  containerId: string,
  options: { tail: number },
  handlers: { onLine: (line: LogLine) => void; onEnd: (reason: string) => void },
): Promise<LogFollower> {
  const stream = await docker.getContainer(containerId).logs({
    follow: true,
    stdout: true,
    stderr: true,
    timestamps: true,
    tail: options.tail,
  });

  const decoder = createLogDecoder(handlers.onLine);
  let done = false;

  const finish = (reason: string) => {
    if (done) return;
    done = true;
    decoder.flush();
    handlers.onEnd(reason);
  };

  stream.on("data", (chunk: Buffer | string) => {
    if (!done) decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  stream.on("error", (err: Error) => finish(err.message || "log unavailable"));
  stream.on("end", () => finish("log ended"));
  stream.on("close", () => finish("log ended"));

  return {
    stop() {
      if (done) return;
      done = true;
      (stream as { destroy?: () => void }).destroy?.();
    },
  };
}
