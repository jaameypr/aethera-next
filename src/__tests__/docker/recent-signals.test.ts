import { describe, it, expect } from "vitest";
import { RecentSignals } from "@/lib/docker/recent-signals";

// The listener's memory of stop requests and out-of-memory kills, until the
// exit that follows: per host, for a while only, and only so much per host.

describe("the memory of recent signals", () => {
  it("is read once, and only while it is recent", () => {
    const m = new RecentSignals({ ttlMs: 1000, perHost: 10 });
    m.note("local", "a", 0);
    expect(m.take("local", "a", 500)).toBe(true);
    expect(m.take("local", "a", 500)).toBe(false);
    m.note("local", "b", 0);
    expect(m.take("local", "b", 1001)).toBe(false);
  });

  it("keeps hosts apart", () => {
    const m = new RecentSignals({ ttlMs: 1000, perHost: 10 });
    m.note("node-b", "a", 0);
    expect(m.take("local", "a", 1)).toBe(false);
    expect(m.take("node-b", "a", 1)).toBe(true);
  });

  it("lets go of what is too old, and keeps at most so much per host, the newest", () => {
    const m = new RecentSignals({ ttlMs: 1000, perHost: 100 });
    for (let i = 0; i < 50; i++) m.note("node-b", `old${i}`, 0);
    m.note("node-b", "new", 2000);
    expect(m.size("node-b")).toBe(1);

    for (let i = 0; i < 10_000; i++) m.note("node-b", `c${i}`, 3000);
    expect(m.size("node-b")).toBe(100);
    expect(m.take("node-b", "c9999", 3000)).toBe(true);
    expect(m.take("node-b", "c0", 3000)).toBe(false);

    m.note("local", "x", 3000);
    expect(m.size("local")).toBe(1);
    expect(m.size()).toBe(100);
  });
});
