import { describe, it, expect, beforeEach } from "vitest";
import { limitNode, limitUnauthenticated, readBytes, resetRateLimits, RATES } from "@/lib/nodes/limits";

// Limits on what reaches the panel from outside: callers without a session
// cannot crowd out the nodes that have one.

function from(address: string): Request {
  return new Request("https://panel.example.com/api/runner/session/challenge", {
    method: "POST",
    headers: { "x-forwarded-for": address },
  });
}

beforeEach(() => resetRateLimits());

describe("rate limits", () => {
  it("keeps an enrolled node going while callers from made-up addresses flood the panel", () => {
    let refused = 0;
    for (let i = 0; i < 30_000; i++) {
      try {
        limitUnauthenticated(from(`198.51.${Math.floor(i / 250)}.${i % 250}`), "session");
      } catch {
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(30_000 - RATES.session.overall - 1);
    expect(() => limitNode("65f0000000000000000000a1")).not.toThrow();
  });

  it("refuses one address that keeps calling", () => {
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
    await expect(readBytes(req, 4096)).rejects.toMatchObject({ status: 413 });
    expect(pulled).toBeLessThan(20);
  });
});
