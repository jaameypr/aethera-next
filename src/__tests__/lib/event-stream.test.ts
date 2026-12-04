import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { openEventStream } from "@/lib/streams/event-stream";

/** Stands in for the browser's EventSource. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];

  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((event: { data?: string }) => void)[]>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (event: { data?: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  close() {
    this.closed = true;
  }

  // --- what the server / network does ---
  open() {
    this.onopen?.();
  }
  message(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
  emit(type: string, data?: unknown) {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(data === undefined ? {} : { data: JSON.stringify(data) });
    }
  }
}

const sources = () => FakeEventSource.instances;
const latest = () => sources()[sources().length - 1];

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("openEventStream", () => {
  it("delivers default and named events, parsed", () => {
    const onEvent = vi.fn();
    const stream = openEventStream({ url: "/s", events: ["history"], onEvent });

    latest().open();
    latest().emit("history", [{ cpu: 1 }]);
    latest().message({ cpu: 2 });

    expect(onEvent.mock.calls).toEqual([
      ["history", [{ cpu: 1 }]],
      ["message", { cpu: 2 }],
    ]);
    stream.close();
  });

  it("connects again after the server ends the stream", () => {
    // The server ends a stream when a container stops or is replaced. The
    // view used to stay frozen from then on.
    const onDown = vi.fn();
    const stream = openEventStream({ url: "/s", onEvent: vi.fn(), onDown });
    latest().open();

    latest().emit("end", { reason: "container is gone" });

    expect(onDown).toHaveBeenCalledTimes(1);
    expect(sources()[0].closed).toBe(true);
    expect(sources()).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    expect(sources()).toHaveLength(2);
    stream.close();
  });

  it("connects again after an HTTP error, which a bare EventSource never does", () => {
    const stream = openEventStream({ url: "/s", onEvent: vi.fn() });

    // e.g. 401 after the login expired, or 502 while the panel restarts
    latest().emit("error");

    vi.advanceTimersByTime(1_000);
    expect(sources()).toHaveLength(2);
    stream.close();
  });

  it("waits longer each time while it keeps failing, up to ten seconds", () => {
    const stream = openEventStream({ url: "/s", onEvent: vi.fn() });
    const waits: number[] = [];

    for (let i = 0; i < 7; i++) {
      latest().emit("error");
      const before = sources().length;
      let waited = 0;
      while (sources().length === before) {
        vi.advanceTimersByTime(1_000);
        waited += 1_000;
      }
      waits.push(waited);
    }

    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000]);
    stream.close();
  });

  it("starts with a short wait again after a connection that held", () => {
    const stream = openEventStream({ url: "/s", onEvent: vi.fn() });
    latest().emit("error");
    vi.advanceTimersByTime(1_000);
    latest().emit("error");
    vi.advanceTimersByTime(2_000);
    expect(sources()).toHaveLength(3);

    latest().open();
    vi.advanceTimersByTime(60_000); // a healthy minute
    latest().emit("error");

    vi.advanceTimersByTime(1_000);
    expect(sources()).toHaveLength(4);
    stream.close();
  });

  it("reads once when told not to reconnect", () => {
    const onDown = vi.fn();
    const stream = openEventStream({
      url: "/s",
      onEvent: vi.fn(),
      onDown,
      shouldReconnect: () => false,
    });
    latest().open();

    latest().emit("end", {});
    vi.advanceTimersByTime(60_000);

    expect(onDown).toHaveBeenCalledTimes(1);
    expect(sources()).toHaveLength(1);
    stream.close();
  });

  it("ignores a connection it has already replaced", () => {
    const onEvent = vi.fn();
    const stream = openEventStream({ url: "/s", onEvent });
    const first = latest();

    stream.reconnect();
    first.message({ stale: true });
    first.emit("error");
    vi.advanceTimersByTime(60_000);

    expect(onEvent).not.toHaveBeenCalled();
    expect(sources()).toHaveLength(2);
    stream.close();
  });

  it("wake reconnects at once when down, and leaves a working connection alone", () => {
    const stream = openEventStream({ url: "/s", onEvent: vi.fn() });
    latest().open();

    stream.wake();
    expect(sources()).toHaveLength(1);

    latest().emit("error");
    stream.wake(); // the laptop woke up: do not sit out the delay
    expect(sources()).toHaveLength(2);

    vi.advanceTimersByTime(60_000);
    expect(sources()).toHaveLength(2); // the pending retry was cancelled
    stream.close();
  });

  it("stops for good when closed", () => {
    const stream = openEventStream({ url: "/s", onEvent: vi.fn() });
    latest().emit("error");

    stream.close();
    vi.advanceTimersByTime(60_000);

    expect(sources()).toHaveLength(1);
  });
});
