import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  refreshOutcome,
  startTokenRefresh,
  type RefreshOutcome,
} from "@/lib/auth/token-refresh-loop";

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

/** A session whose access token expires `ms` from now; refreshing renews it. */
function session(expiresInMs: number | null, outcomes: RefreshOutcome[] = []) {
  let expiry = expiresInMs === null ? null : new Date(Date.now() + expiresInMs);
  const onSessionEnded = vi.fn();
  const refresh = vi.fn(async () => {
    const outcome = outcomes.shift() ?? "ok";
    if (outcome === "ok") expiry = new Date(Date.now() + 15 * MINUTE);
    return outcome;
  });
  return {
    refresh,
    onSessionEnded,
    setExpiry: (ms: number) => {
      expiry = new Date(Date.now() + ms);
    },
    deps: { readExpiry: () => expiry, refresh, onSessionEnded },
  };
}

describe("refreshOutcome", () => {
  it("treats only an explicit refusal as the end of the session", () => {
    expect(refreshOutcome(200)).toBe("ok");
    expect(refreshOutcome(401)).toBe("rejected");
    expect(refreshOutcome(400)).toBe("rejected");
    expect(refreshOutcome(500)).toBe("unavailable");
    expect(refreshOutcome(502)).toBe("unavailable");
    expect(refreshOutcome(504)).toBe("unavailable");
  });
});

describe("startTokenRefresh", () => {
  it("refreshes one minute before the access token runs out", async () => {
    const s = session(15 * MINUTE);
    const loop = startTokenRefresh(s.deps);
    loop.check();

    await vi.advanceTimersByTimeAsync(14 * MINUTE - 1);
    expect(s.refresh).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(s.refresh).toHaveBeenCalledTimes(1);
    loop.stop();
  });

  it("refreshes at once when the token is already gone", async () => {
    const s = session(null);
    const loop = startTokenRefresh(s.deps);
    loop.check();

    await vi.advanceTimersByTimeAsync(0);
    expect(s.refresh).toHaveBeenCalledTimes(1);
    loop.stop();
  });

  it("stays signed in when the server cannot be reached, and tries again", async () => {
    const s = session(null, ["unavailable", "unavailable", "ok"]);
    const loop = startTokenRefresh(s.deps);
    loop.check();

    await vi.advanceTimersByTimeAsync(0);
    expect(s.refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.refresh).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.refresh).toHaveBeenCalledTimes(3);

    expect(s.onSessionEnded).not.toHaveBeenCalled();
    loop.stop();
  });

  it("ends the session when the server refuses the refresh token", async () => {
    const s = session(null, ["rejected"]);
    const loop = startTokenRefresh(s.deps);
    loop.check();

    await vi.advanceTimersByTimeAsync(0);
    expect(s.onSessionEnded).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(s.refresh).toHaveBeenCalledTimes(1);
    loop.stop();
  });

  it("keeps the session when another tab refreshed in the meantime", async () => {
    const s = session(null);
    s.refresh.mockImplementationOnce(async () => {
      s.setExpiry(15 * MINUTE); // the other tab's refresh landed first
      return "rejected";
    });
    const loop = startTokenRefresh(s.deps);
    loop.check();

    await vi.advanceTimersByTimeAsync(0);
    expect(s.onSessionEnded).not.toHaveBeenCalled();
    loop.stop();
  });

  it("does not hammer the server when this computer's clock runs ahead", async () => {
    // Every renewed token already looks expired to a clock that is far ahead.
    const expiry = new Date(Date.now() - 20 * MINUTE);
    const refresh = vi.fn(async (): Promise<RefreshOutcome> => "ok");
    const loop = startTokenRefresh({
      readExpiry: () => expiry,
      refresh,
      onSessionEnded: vi.fn(),
    });
    loop.check();

    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it("stops for good once stopped", async () => {
    const s = session(2 * MINUTE);
    const loop = startTokenRefresh(s.deps);
    loop.check();
    loop.stop();

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(s.refresh).not.toHaveBeenCalled();
  });
});
