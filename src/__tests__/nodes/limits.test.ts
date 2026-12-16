import { describe, it, expect, beforeEach } from "vitest";
import {
  limitNode,
  limitUnauthenticated,
  MAX_TRACKED,
  noteFailedOpening,
  readBytes,
  resetRateLimits,
  RATES,
  withinRate,
} from "@/lib/nodes/limits";

// Limits on what reaches the panel from outside: callers without a session
// cannot crowd out the nodes that have one, and a window an address header
// can be put into never refuses what would hold.

function from(address: string): Request {
  return new Request("https://panel.example.com/api/runner/session/challenge", {
    method: "POST",
    headers: { "x-forwarded-for": address },
  });
}

const fill = (count: number) => {
  for (let i = 0; i < count; i++) {
    withinRate("anonymous", `session-failed:10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, 30, 60_000);
  }
};

beforeEach(() => resetRateLimits());

describe("rate limits", () => {
  it("keeps an enrolled node going while callers from made-up addresses flood the panel", () => {
    for (let i = 0; i < 30_000; i++) noteFailedOpening(from(`198.51.${Math.floor(i / 250)}.${i % 250}`));
    expect(() => limitNode("65f0000000000000000000a1")).not.toThrow();
  });

  it("answers 429 to an address's failures only once there are more than it may have", () => {
    const answers = Array.from({ length: RATES.session.failedPerAddress + 1 }, () => noteFailedOpening(from("192.0.2.5")));
    expect(answers.slice(0, -1).every((tooMany) => !tooMany)).toBe(true);
    expect(answers.at(-1)).toBe(true);
    expect(noteFailedOpening(from("192.0.2.6"))).toBe(false);
  });

  it("answers 429 to every failure once all callers together have failed too often", () => {
    for (let i = 0; i < RATES.session.failedOverall; i++) noteFailedOpening(from(`198.18.${(i >> 8) & 255}.${i & 255}`));
    expect(noteFailedOpening(from("203.0.113.99"))).toBe(true);
  });

  it("keeps its count of failures over all callers while made-up addresses fill the table", () => {
    for (let i = 0; i < RATES.session.failedOverall; i++) noteFailedOpening(from(`198.18.${(i >> 8) & 255}.${i & 255}`));
    fill(MAX_TRACKED * 2);
    expect(noteFailedOpening(from("203.0.113.99"))).toBe(true);
  });

  it("still counts an address it has not seen when the table of addresses is full", () => {
    fill(MAX_TRACKED + 10);
    expect(noteFailedOpening(from("203.0.113.99"))).toBe(false);
  });

  it("refuses one address that keeps enrolling", () => {
    const statuses: number[] = [];
    for (let i = 0; i < RATES.enroll.perAddress + 2; i++) {
      try {
        limitUnauthenticated(from("203.0.113.7"), "enroll");
        statuses.push(200);
      } catch (err) {
        statuses.push((err as { status: number }).status);
      }
    }
    expect(statuses.slice(0, RATES.enroll.perAddress).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("bodies", () => {
  it("stops reading a body as soon as it is longer than allowed, whatever it claims", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
        if (pulled > 10_000) controller.close();
      },
    });
    const req = new Request("https://panel.example.com/x", {
      method: "POST",
      body: stream,
      // @ts-expect-error Node's fetch wants this for a streamed body
      duplex: "half",
    });
    // Only the length of what was read: a failure would print ten megabytes.
    await expect(readBytes(req, 4096).then((read) => read.length)).rejects.toMatchObject({ status: 413 });
    expect(pulled).toBeLessThan(20);
  });
});
