// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";

// ---------------------------------------------------------------------------
// EventSource mock
// ---------------------------------------------------------------------------

class MockEventSource {
  static instances: MockEventSource[] = [];

  url: string;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private listeners: Record<string, ((e: Event) => void)[]> = {};

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (e: Event) => void) {
    (this.listeners[type] ??= []).push(handler);
  }

  removeEventListener(type: string, handler: (e: Event) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((h) => h !== handler);
  }

  dispatchMessage(data: object) {
    const ev = new MessageEvent("message", { data: JSON.stringify(data) });
    this.onmessage?.(ev);
  }

  dispatchNamed(type: string, data: unknown) {
    const ev = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const h of this.listeners[type] ?? []) h(ev);
  }

  dispatchOpen() {
    this.onopen?.(new Event("open"));
  }

  dispatchError() {
    const handlers = this.listeners["error"] ?? [];
    const ev = new Event("error");
    for (const h of handlers) h(ev);
    this.onerror?.(ev);
  }

  close() {}
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(() => {
  // Unmount first: the hook reconnects by itself for as long as it is mounted.
  cleanup();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("useMetricsStream", () => {
  async function importHook() {
    const mod = await import("@/components/servers/MetricsCharts");
    // We need to export the hook separately — for now access it via the module
    // since MetricsCharts.tsx exports useMetricsStream as a named export.
    return mod;
  }

  function makeFrame(i: number) {
    return {
      ts: new Date(Date.now() + i * 1000).toISOString(),
      cpuPct: i * 1.0,
      ramUsed: i * 1024 * 1024,
      ramLimit: 4096 * 1024 * 1024,
      ramPct: (i / 40) * 100,
    };
  }

  it("accumulates 5 points from 5 SSE messages", async () => {
    const { useMetricsStream } = await import("@/components/servers/MetricsCharts");
    const { result } = renderHook(() => useMetricsStream("server-1"));

    const es = MockEventSource.instances[0];
    expect(es).toBeDefined();

    for (let i = 0; i < 5; i++) {
      act(() => es.dispatchMessage(makeFrame(i)));
    }

    expect(result.current.points).toHaveLength(5);
  });

  it("caps the buffer at 100 points after 101 messages", async () => {
    const { useMetricsStream } = await import("@/components/servers/MetricsCharts");
    const { result } = renderHook(() => useMetricsStream("server-2"));

    const es = MockEventSource.instances[0];

    for (let i = 0; i < 101; i++) {
      act(() => es.dispatchMessage(makeFrame(i)));
    }

    expect(result.current.points).toHaveLength(100);
  });

  it("sets connected=true on onopen", async () => {
    const { useMetricsStream } = await import("@/components/servers/MetricsCharts");
    const { result } = renderHook(() => useMetricsStream("server-3"));

    const es = MockEventSource.instances[0];
    expect(result.current.connected).toBe(false);

    act(() => es.dispatchOpen());

    expect(result.current.connected).toBe(true);
  });

  it("sets connected=false on error", async () => {
    const { useMetricsStream } = await import("@/components/servers/MetricsCharts");
    const { result } = renderHook(() => useMetricsStream("server-4"));

    const es = MockEventSource.instances[0];

    act(() => es.dispatchOpen());
    expect(result.current.connected).toBe(true);

    act(() => es.dispatchError());
    expect(result.current.connected).toBe(false);
  });

  it("does not connect while the server is not running", async () => {
    const { useMetricsStream } = await import("@/components/servers/MetricsCharts");
    const { rerender } = renderHook(
      ({ enabled }) => useMetricsStream("server-5", { enabled }),
      { initialProps: { enabled: false } },
    );
    expect(MockEventSource.instances).toHaveLength(0);

    rerender({ enabled: true });

    expect(MockEventSource.instances).toHaveLength(1);
  });

  it("replaces its samples with the history sent on connect, so a reconnect leaves no duplicates", async () => {
    const { useMetricsStream } = await import("@/components/servers/MetricsCharts");
    const { result } = renderHook(() => useMetricsStream("server-6"));
    const es = MockEventSource.instances[0];

    const frames = [0, 1, 2].map(makeFrame);
    act(() => es.dispatchNamed("history", frames.slice(0, 2)));
    act(() => es.dispatchMessage(frames[2]));
    expect(result.current.points).toHaveLength(3);

    // A sample that is in the history and also arrives live counts once.
    act(() => es.dispatchMessage(frames[2]));
    expect(result.current.points).toHaveLength(3);

    // After a reconnect the panel sends what it has; that is what is shown.
    act(() => es.dispatchNamed("history", frames));
    expect(result.current.points).toHaveLength(3);
  });

  it("connects again after the stream ends", async () => {
    vi.useFakeTimers();
    try {
      const { useMetricsStream } = await import("@/components/servers/MetricsCharts");
      renderHook(() => useMetricsStream("server-7"));
      const es = MockEventSource.instances[0];

      // The container was replaced (restart): the panel ends the stream.
      act(() => es.dispatchNamed("end", { reason: "container is gone" }));
      act(() => vi.advanceTimersByTime(1_000));

      expect(MockEventSource.instances).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
