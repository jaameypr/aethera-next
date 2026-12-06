import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// ---------------------------------------------------------------------------
// A stand-in for Docker's stats stream
// ---------------------------------------------------------------------------

class FakeStatsStream extends EventEmitter {
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

const dockerStreams: FakeStatsStream[] = [];
let failToOpen = false;

vi.mock("@pruefertit/docker-orchestrator", () => ({
  streamMetrics: vi.fn(async () => {
    if (failToOpen) throw new Error("no such container");
    const stream = new FakeStatsStream();
    dockerStreams.push(stream);
    return stream;
  }),
}));

vi.mock("@/lib/docker/orchestrator", () => ({
  getDockerClient: vi.fn(async () => ({})),
}));

import { subscribeMetrics, toFrame, type MetricsFrame } from "@/lib/docker/metrics-hub";
import type { Host } from "@/host/types";

/** A Docker sample: CPU as percent of one core, memory in MB. */
function sample(second: number, cpuPercent = 50, usedMb = 1024, limitMb = 4096) {
  return {
    containerId: "c",
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
    cpu: { percent: cpuPercent, cores: 8 },
    memory: {
      usedBytes: usedMb * 1024 * 1024,
      limitBytes: limitMb * 1024 * 1024,
      percent: (usedMb / limitMb) * 100,
    },
    network: { rxBytes: 0, txBytes: 0, rxBytesPerSec: 0, txBytesPerSec: 0 },
    blockIO: { readBytes: 0, writeBytes: 0 },
  };
}

function viewer() {
  const frames: MetricsFrame[] = [];
  const ended: string[] = [];
  return {
    frames,
    ended,
    subscriber: {
      onFrame: (frame: MetricsFrame) => frames.push(frame),
      onEnd: (reason: string) => ended.push(reason),
    },
  };
}

let containerNumber = 0;
/** Every test gets a container of its own; hubs are shared process-wide. */
const nextContainer = () => `container-${++containerNumber}`;

/** Lets the hub finish opening its Docker stream. */
const opened = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  dockerStreams.length = 0;
  failToOpen = false;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("subscribeMetrics", () => {
  it("reads Docker once for all viewers of a container, and stores each sample once", async () => {
    const id = nextContainer();
    const a = viewer();
    const b = viewer();

    const first = subscribeMetrics(id, a.subscriber);
    const second = subscribeMetrics(id, b.subscriber);
    await opened();

    expect(dockerStreams).toHaveLength(1);

    dockerStreams[0].emit("data", sample(1));
    dockerStreams[0].emit("data", sample(2));

    expect(a.frames).toHaveLength(2);
    expect(b.frames).toHaveLength(2);

    // Two viewers used to mean every sample twice in the shared history.
    const late = subscribeMetrics(id, viewer().subscriber);
    expect(late.history.map((f) => f.ts)).toEqual([
      "2026-01-01T00:00:01.000Z",
      "2026-01-01T00:00:02.000Z",
    ]);

    first.unsubscribe();
    second.unsubscribe();
    late.unsubscribe();
  });

  it("keeps only the most recent minute of samples", async () => {
    const id = nextContainer();
    const sub = subscribeMetrics(id, viewer().subscriber);
    await opened();

    for (let i = 0; i < 59; i++) dockerStreams[0].emit("data", sample(i));
    dockerStreams[0].emit("data", sample(59));
    dockerStreams[0].emit("data", { ...sample(0), timestamp: new Date(Date.UTC(2026, 0, 1, 0, 1, 0)) });

    const { history, unsubscribe } = subscribeMetrics(id, viewer().subscriber);
    expect(history).toHaveLength(60);
    expect(history[0].ts).toBe("2026-01-01T00:00:01.000Z");

    sub.unsubscribe();
    unsubscribe();
  });

  it("stops reading Docker, and forgets the history, once nobody is watching", async () => {
    const id = nextContainer();
    const sub = subscribeMetrics(id, viewer().subscriber);
    await opened();
    dockerStreams[0].emit("data", sample(1));

    sub.unsubscribe();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(dockerStreams[0].stopped).toBe(true);

    // A viewer an hour later gets fresh samples, not the old ones replayed.
    const later = subscribeMetrics(id, viewer().subscriber);
    await opened();
    expect(later.history).toEqual([]);
    expect(dockerStreams).toHaveLength(2);
    later.unsubscribe();
  });

  it("keeps the stream across a quick reconnect", async () => {
    const id = nextContainer();
    const sub = subscribeMetrics(id, viewer().subscriber);
    await opened();
    dockerStreams[0].emit("data", sample(1));

    sub.unsubscribe(); // page reload
    await vi.advanceTimersByTimeAsync(3_000);
    const again = subscribeMetrics(id, viewer().subscriber);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(dockerStreams).toHaveLength(1);
    expect(dockerStreams[0].stopped).toBe(false);
    expect(again.history).toHaveLength(1);
    again.unsubscribe();
  });

  it("tells viewers when the container is gone, and starts over for the next one", async () => {
    const id = nextContainer();
    const a = viewer();
    subscribeMetrics(id, a.subscriber);
    await opened();

    dockerStreams[0].emit("end");

    expect(a.ended).toEqual(["container is gone"]);

    const next = subscribeMetrics(id, viewer().subscriber);
    await opened();
    expect(dockerStreams).toHaveLength(2);
    next.unsubscribe();
  });

  it("tells the viewer when Docker cannot provide metrics", async () => {
    failToOpen = true;
    const a = viewer();

    subscribeMetrics(nextContainer(), a.subscriber);
    await opened();

    expect(a.ended).toEqual(["no such container"]);
  });
});

describe("subscribeMetrics on more than one host", () => {
  /** A host whose followMetrics hands each follower to the test. */
  function hostNamed(id: string) {
    const sinks: { onMetrics(m: unknown): void }[] = [];
    const followMetrics = vi.fn(async (_container: string, sink: { onMetrics(m: unknown): void }) => {
      sinks.push(sink);
      return { stop() {} };
    });
    return { host: { id, containers: { followMetrics } } as unknown as Host, sinks, followMetrics };
  }
  const metrics = (percent: number) => ({
    time: Date.UTC(2026, 0, 1),
    cpu: { percent, cores: 2 },
    memory: { usedBytes: 1, limitBytes: 2, percent: 50 },
  });

  it("keeps the same container id on two hosts apart", async () => {
    const id = nextContainer();
    const one = hostNamed("65f0000000000000000000a1");
    const two = hostNamed("65f0000000000000000000a2");
    const a = viewer();
    const b = viewer();

    subscribeMetrics(id, a.subscriber, undefined, one.host);
    subscribeMetrics(id, b.subscriber, undefined, two.host);
    await opened();

    expect(one.followMetrics).toHaveBeenCalledTimes(1);
    expect(two.followMetrics).toHaveBeenCalledTimes(1);
    one.sinks[0].onMetrics(metrics(20));
    two.sinks[0].onMetrics(metrics(80));
    expect(a.frames.map((f) => f.cpu)).toEqual([10]);
    expect(b.frames.map((f) => f.cpu)).toEqual([40]);
  });
});

describe("toFrame", () => {
  it("reports CPU as a share of what the server may use", () => {
    // 150 % of one core on a server limited to 2 cores = 75 % of its CPU.
    expect(toFrame(sample(1, 150), 2)?.cpu).toBe(75);
    // Without a limit, the whole host counts (8 cores here).
    expect(toFrame(sample(1, 400))?.cpu).toBe(50);
  });

  it("never reports more than 100 %", () => {
    expect(toFrame(sample(1, 260), 2)?.cpu).toBe(100);
  });

  it("drops the empty samples Docker sends while a container is down", () => {
    const down = sample(1);
    down.cpu.percent = Number.NaN;
    down.memory.limitBytes = 0;

    expect(toFrame(down)).toBeNull();
  });

  it("reports memory against the container's limit", () => {
    expect(toFrame(sample(1, 50, 1024, 4096))).toMatchObject({
      ramUsed: 1024 * 1024 * 1024,
      ramLimit: 4096 * 1024 * 1024,
      ramPct: 25,
    });
  });
});
