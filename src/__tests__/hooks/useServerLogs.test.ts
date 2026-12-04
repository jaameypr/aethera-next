// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useServerLogs } from "@/lib/hooks/use-server-logs";

/** Stands in for the browser's EventSource. */
class MockEventSource {
  static instances: MockEventSource[] = [];

  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  private listeners: Record<string, ((e: Event) => void)[]> = {};

  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (e: Event) => void) {
    (this.listeners[type] ??= []).push(handler);
  }

  close() {
    this.closed = true;
  }

  open() {
    this.onopen?.();
  }

  emit(type: string, data: unknown = {}) {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const handler of this.listeners[type] ?? []) handler(event);
  }
}

const sources = () => MockEventSource.instances;
const latest = () => sources()[sources().length - 1];

function line(message: string) {
  return { stream: "stdout", message, timestamp: "2026-01-01T00:00:00.000Z" };
}

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useServerLogs", () => {
  it("shows the existing log, then appends what the server writes", () => {
    const { result } = renderHook(() => useServerLogs("srv"));
    expect(result.current.loading).toBe(true);

    act(() => {
      latest().open();
      latest().emit("snapshot", [line("Starting"), line("Loading world")]);
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.connected).toBe(true);

    act(() => latest().emit("lines", [line("Done (3.2s)!"), line("Player joined")]));

    expect(result.current.logs.map((l) => l.message)).toEqual([
      "Starting",
      "Loading world",
      "Done (3.2s)!",
      "Player joined",
    ]);
  });

  it("asks for as many lines as it keeps", () => {
    renderHook(() => useServerLogs("srv", { maxLines: 300 }));

    expect(latest().url).toBe("/api/servers/srv/logs/stream?tail=300");
  });

  it("gives every line an id that stays the same as more lines arrive", () => {
    const { result } = renderHook(() => useServerLogs("srv"));
    act(() => latest().emit("snapshot", [line("a"), line("b")]));
    const before = result.current.logs.map((l) => l.id);

    act(() => latest().emit("lines", [line("c")]));

    const after = result.current.logs.map((l) => l.id);
    expect(after.slice(0, 2)).toEqual(before);
    expect(new Set(after).size).toBe(3);
  });

  it("keeps only the newest lines", () => {
    const { result } = renderHook(() => useServerLogs("srv", { maxLines: 3 }));
    act(() => latest().emit("snapshot", [line("1"), line("2")]));

    act(() => latest().emit("lines", [line("3"), line("4"), line("5")]));

    expect(result.current.logs.map((l) => l.message)).toEqual(["3", "4", "5"]);
  });

  it("reconnects after the server restarts, without repeating or losing lines", () => {
    // When a server crashed and Docker restarted it, the log stream ended and
    // the view stayed frozen; and a reconnect appended the same lines again.
    const { result } = renderHook(() => useServerLogs("srv"));
    act(() => {
      latest().open();
      latest().emit("snapshot", [line("old 1"), line("old 2")]);
      latest().emit("end", { reason: "log ended" });
    });
    expect(result.current.connected).toBe(false);

    act(() => vi.advanceTimersByTime(1_000));
    expect(sources()).toHaveLength(2);

    act(() => {
      latest().open();
      latest().emit("snapshot", [line("old 2"), line("new 1")]);
    });

    expect(result.current.logs.map((l) => l.message)).toEqual(["old 2", "new 1"]);
  });

  it("reads the log of a stopped server once, without reconnecting", () => {
    const { result } = renderHook(() => useServerLogs("srv", { live: false }));
    act(() => {
      latest().open();
      latest().emit("snapshot", [line("Stopping server")]);
      latest().emit("end", { reason: "log ended" });
    });

    act(() => vi.advanceTimersByTime(60_000));

    expect(sources()).toHaveLength(1);
    expect(result.current.logs).toHaveLength(1);
  });

  it("connects again when the server is started", () => {
    const { rerender } = renderHook(({ live }) => useServerLogs("srv", { live }), {
      initialProps: { live: false },
    });
    act(() => latest().emit("end", {}));
    expect(sources()).toHaveLength(1);

    rerender({ live: true });

    expect(sources()).toHaveLength(2);
  });

  it("stops saying loading when there is no log to read", () => {
    const { result } = renderHook(() => useServerLogs("srv", { live: false }));

    act(() => latest().emit("error"));

    expect(result.current.loading).toBe(false);
  });

  it("clear empties the view; reload reads the log again", () => {
    const { result } = renderHook(() => useServerLogs("srv"));
    act(() => latest().emit("snapshot", [line("a")]));

    act(() => result.current.clear());
    expect(result.current.logs).toEqual([]);

    act(() => result.current.reload());
    expect(sources()).toHaveLength(2);
    expect(result.current.loading).toBe(true);

    act(() => latest().emit("snapshot", [line("a"), line("b")]));
    expect(result.current.logs).toHaveLength(2);
  });
});
