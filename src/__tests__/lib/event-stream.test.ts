import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { openEventStream } from "@/lib/streams/event-stream";
import { FakeEventSource } from "./fake-event-source";

const sources = () => FakeEventSource.instances;
const latest = () => sources()[sources().length - 1];

beforeEach(() => {
  FakeEventSource.reset();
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

describe("a stream that asks why it was refused", () => {
  const answer = (status: number, body: unknown = null) =>
    ({ status, json: async () => (body === null ? Promise.reject(new SyntaxError("no JSON")) : body) }) as Response;
  const fetched = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    fetched.mockReset();
    vi.stubGlobal("fetch", fetched);
  });

  const open = () => {
    const onRefused = vi.fn();
    const onDown = vi.fn();
    return { onRefused, onDown, stream: openEventStream({ url: "/s", onEvent: vi.fn(), onDown, onRefused }) };
  };

  it.each([
    [401, { error: "Unauthorized" }, undefined],
    [404, { error: "Node not found", code: "NODE_NOT_FOUND" }, "NODE_NOT_FOUND"],
    [403, null, undefined],
    [429, { code: 5 }, undefined],
  ])("is told a %i once, with its code, and does not connect again by itself", async (status, body, code) => {
    fetched.mockResolvedValue(answer(status, body));
    const { onRefused, onDown, stream } = open();
    latest().refuse();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched.mock.calls[0][0]).toBe("/s");
    expect(new Headers(fetched.mock.calls[0][1].headers).get("accept")).toBe("text/event-stream");
    expect(onRefused.mock.calls).toEqual([[{ status, code }]]);
    expect(onDown).toHaveBeenCalledTimes(1);

    stream.wake();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sources()).toHaveLength(1);
    // Only who holds it can say that it is worth another try.
    stream.reconnect();
    expect(sources()).toHaveLength(2);
    stream.close();
  });

  it("goes on trying after an answer that may pass: a 5xx, none at all, or a stream", async () => {
    const signals: AbortSignal[] = [];
    const answers = [() => answer(502), () => Promise.reject(new TypeError("Failed to fetch")), () => answer(200)];
    fetched.mockImplementation(async (_url, init) => {
      signals.push(init.signal!);
      return answers[signals.length - 1]();
    });
    const { onRefused, stream } = open();
    for (const wait of [1_000, 2_000, 4_000]) {
      latest().refuse();
      const before = sources().length;
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(sources()).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(sources()).toHaveLength(before + 1);
    }
    expect(onRefused).not.toHaveBeenCalled();
    // What was a stream after all is let go of.
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    stream.close();
  });

  it("goes on when the question itself gets no answer", async () => {
    fetched.mockImplementation(
      (_url, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    const { onRefused, stream } = open();
    latest().refuse();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sources()).toHaveLength(2);
    expect(onRefused).not.toHaveBeenCalled();
    stream.close();
  });

  it("asks only after a refusal: not when the network failed, nor when an open connection dropped", async () => {
    const { stream } = open();
    latest().emit("error");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sources()).toHaveLength(2);
    latest().open();
    latest().refuse();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sources()).toHaveLength(3);
    latest().emit("end", {});
    expect(fetched).not.toHaveBeenCalled();
    stream.close();
  });

  it("says nothing once it was closed, or connected again, while it asked", async () => {
    let say!: (res: Response) => void;
    fetched.mockImplementation(() => new Promise((resolve) => (say = resolve)));
    const first = open();
    latest().refuse();
    first.stream.close();
    say(answer(404));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.onRefused).not.toHaveBeenCalled();
    expect(sources()).toHaveLength(1);

    const second = open();
    latest().refuse();
    second.stream.wake();
    expect(sources()).toHaveLength(3);
    say(answer(404));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.onRefused).not.toHaveBeenCalled();
    expect(sources()).toHaveLength(3);
    second.stream.close();
  });

  it("is an option: without it nothing is asked, and it tries again as ever", async () => {
    const stream = openEventStream({ url: "/s", onEvent: vi.fn() });
    latest().refuse();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sources()).toHaveLength(2);
    expect(fetched).not.toHaveBeenCalled();
    stream.close();
  });
});
