import { describe, it, expect, vi } from "vitest";
import { PassThrough } from "node:stream";
import {
  createLogDecoder,
  followContainerLog,
  type LogLine,
} from "@/lib/docker/log-follow";

// ---------------------------------------------------------------------------
// Docker's log stream format: frames of [type, 0, 0, 0, length (4 bytes)] + payload
// ---------------------------------------------------------------------------

const STDOUT = 1;
const STDERR = 2;

function frame(type: number, payload: string | Buffer): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

const TS = "2026-01-01T12:00:00.123456789Z";
const entry = (text: string, ts = TS) => `${ts} ${text}\n`;

function decodeAll(...chunks: Buffer[]): LogLine[] {
  const lines: LogLine[] = [];
  const decoder = createLogDecoder((line) => lines.push(line));
  for (const chunk of chunks) decoder.push(chunk);
  decoder.flush();
  return lines;
}

describe("createLogDecoder", () => {
  it("reads lines with the stream they were written to and their time", () => {
    const lines = decodeAll(
      frame(STDOUT, entry("[Server thread/INFO]: Done (3.2s)!")),
      frame(STDERR, entry("java.lang.OutOfMemoryError", "2026-01-01T12:00:01.5Z")),
    );

    expect(lines).toEqual([
      {
        stream: "stdout",
        message: "[Server thread/INFO]: Done (3.2s)!",
        timestamp: "2026-01-01T12:00:00.123Z",
      },
      {
        stream: "stderr",
        message: "java.lang.OutOfMemoryError",
        timestamp: "2026-01-01T12:00:01.500Z",
      },
    ]);
  });

  it("reads several entries that arrive in one piece", () => {
    const lines = decodeAll(
      Buffer.concat([frame(STDOUT, entry("one")), frame(STDOUT, entry("two"))]),
    );

    expect(lines.map((l) => l.message)).toEqual(["one", "two"]);
  });

  it("puts an entry together that arrives cut in two", () => {
    const whole = frame(STDOUT, entry("Preparing spawn area: 83%"));

    // Cut inside the header, and inside the text.
    for (const cut of [3, 20]) {
      const lines = decodeAll(whole.subarray(0, cut), whole.subarray(cut));
      expect(lines.map((l) => l.message)).toEqual(["Preparing spawn area: 83%"]);
    }
  });

  it("joins a long line that Docker delivers in several entries", () => {
    // Docker cuts a line longer than 16 KB into entries of its own, each
    // with a time in front and only the last one ending the line. They used
    // to show up as separate, broken lines.
    const first = "x".repeat(16_384);
    const lines = decodeAll(
      frame(STDOUT, `${TS} ${first}`),
      frame(STDOUT, `${TS} rest of the stack trace\n`),
    );

    expect(lines).toHaveLength(1);
    expect(lines[0].message).toBe(`${first}rest of the stack trace`);
  });

  it("keeps a character whole when the cut falls inside it", () => {
    const text = Buffer.from("Größe", "utf8"); // "ö" and "ß" are two bytes each
    const lines = decodeAll(
      frame(STDOUT, Buffer.concat([Buffer.from(`${TS} `), text.subarray(0, 3)])),
      frame(STDOUT, Buffer.concat([Buffer.from(`${TS} `), text.subarray(3), Buffer.from("\n")])),
    );

    expect(lines.map((l) => l.message)).toEqual(["Größe"]);
  });

  it("drops the carriage return of a Windows line ending, and empty lines", () => {
    const lines = decodeAll(frame(STDOUT, `${TS} hello\r\n`), frame(STDOUT, `${TS} \n`));

    expect(lines.map((l) => l.message)).toEqual(["hello"]);
  });

  it("hands out an unfinished last line when the log ends", () => {
    const lines = decodeAll(frame(STDOUT, `${TS} > `));

    expect(lines.map((l) => l.message)).toEqual(["> "]);
  });
});

// ---------------------------------------------------------------------------

function fakeDocker(stream: PassThrough | Error) {
  const logs = vi.fn(async () => {
    if (stream instanceof Error) throw stream;
    return stream;
  });
  const getContainer = vi.fn(() => ({ logs }));
  return { docker: { getContainer } as never, logs, getContainer };
}

function watcher() {
  const lines: string[] = [];
  const ended: string[] = [];
  return {
    lines,
    ended,
    handlers: {
      onLine: (line: LogLine) => lines.push(line.message),
      onEnd: (reason: string) => ended.push(reason),
    },
  };
}

describe("followContainerLog", () => {
  it("asks Docker for the end of the log, with times, and keeps following", async () => {
    const stream = new PassThrough();
    const { docker, logs, getContainer } = fakeDocker(stream);
    const w = watcher();

    await followContainerLog(docker, "abc", { tail: 500 }, w.handlers);
    stream.write(frame(STDOUT, entry("Starting minecraft server")));

    expect(getContainer).toHaveBeenCalledWith("abc");
    expect(logs).toHaveBeenCalledWith({
      follow: true,
      stdout: true,
      stderr: true,
      timestamps: true,
      tail: 500,
    });
    expect(w.lines).toEqual(["Starting minecraft server"]);
    expect(w.ended).toEqual([]);
  });

  it("says the log ended instead of quietly reading on from 'now'", async () => {
    // A crashed server is back up within a second. Reconnecting here with
    // "nothing from the past" lost every line written in between; ending
    // makes the viewer read the log again from its end, complete.
    const stream = new PassThrough();
    const { docker, logs } = fakeDocker(stream);
    const w = watcher();
    await followContainerLog(docker, "abc", { tail: 100 }, w.handlers);

    stream.write(frame(STDOUT, entry("Stopping server")));
    stream.end();
    await new Promise((resolve) => setImmediate(resolve));

    expect(w.lines).toEqual(["Stopping server"]);
    expect(w.ended).toEqual(["log ended"]);
    expect(logs).toHaveBeenCalledTimes(1);
  });

  it("reports a broken connection to Docker as the end, once", async () => {
    const stream = new PassThrough();
    const { docker } = fakeDocker(stream);
    const w = watcher();
    await followContainerLog(docker, "abc", { tail: 100 }, w.handlers);

    stream.destroy(new Error("socket hang up"));
    await new Promise((resolve) => setImmediate(resolve));

    expect(w.ended).toEqual(["socket hang up"]);
  });

  it("stops reading when asked to, without announcing an end", async () => {
    const stream = new PassThrough();
    const { docker } = fakeDocker(stream);
    const w = watcher();
    const follower = await followContainerLog(docker, "abc", { tail: 100 }, w.handlers);

    follower.stop();
    await new Promise((resolve) => setImmediate(resolve));

    expect(stream.destroyed).toBe(true);
    expect(w.ended).toEqual([]);
  });

  it("fails when Docker has no such container", async () => {
    const { docker } = fakeDocker(Object.assign(new Error("no such container"), { statusCode: 404 }));

    await expect(
      followContainerLog(docker, "gone", { tail: 100 }, watcher().handlers),
    ).rejects.toThrow("no such container");
  });
});
