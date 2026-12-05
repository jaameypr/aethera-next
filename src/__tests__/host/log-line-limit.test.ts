import { describe, it, expect } from "vitest";
import { createLogDecoder, type LogLine } from "@/host/local/log-follow";

// A followed log is handed out line by line. A line without an end (a
// program that writes megabytes without a newline) must not grow in memory:
// it is cut at LOG_LINE_MAX_CHARS and marked, and the rest of it is dropped.

function frame(payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

const TS = "2026-01-01T12:00:00.000000000Z";

describe("a line of a followed log", () => {
  it("longer than the limit is cut and marked; the line after it comes whole", async () => {
    const { LOG_LINE_MAX_CHARS } = await import("@/host/limits");
    const lines: LogLine[] = [];
    const decoder = createLogDecoder((line) => lines.push(line));

    // In many frames, as Docker sends a long line.
    const long = "x".repeat(LOG_LINE_MAX_CHARS * 3);
    decoder.push(frame(`${TS} ${long.slice(0, 20_000)}`));
    for (let i = 20_000; i < long.length; i += 20_000) decoder.push(frame(`${TS} ${long.slice(i, i + 20_000)}`));
    decoder.push(frame(`${TS} \n`));
    decoder.push(frame(`${TS} next line\n`));
    decoder.flush();

    expect(lines).toHaveLength(2);
    expect(lines[0].message).toBe(`${"x".repeat(LOG_LINE_MAX_CHARS)} […]`);
    expect(lines[1].message).toBe("next line");
  });

  it("within the limit is handed out as it is", () => {
    const lines: LogLine[] = [];
    const decoder = createLogDecoder((line) => lines.push(line));

    decoder.push(frame(`${TS} ${"y".repeat(1000)}\n`));

    expect(lines.map((l) => l.message)).toEqual(["y".repeat(1000)]);
  });
});
