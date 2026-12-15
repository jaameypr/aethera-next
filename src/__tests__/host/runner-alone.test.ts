import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Autonomy, parseAutonomyList } from "@/host/runner/autonomy";
import { EventReporter } from "@/host/runner/events";
import { RunnerStreams } from "@/host/runner/streams";
import { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS } from "@/host/rules/crash";
import type { Host, HostContainerEvent, StreamHandle } from "@/host/types";

// What a runner does while it cannot reach the panel: starts the servers that
// start with the host after the node booted, stops a server that crashes
// three times in a row, keeps both on disk and reports them later. And the
// streams it keeps for the panel, which never grow without bound.

const A = "a".repeat(64);
const B = "b".repeat(64);
const LIST = {
  crash: { limit: CRASH_LOOP_LIMIT, gapMs: CRASH_STREAK_GAP_MS },
  servers: [
    { projectKey: "proj", identifier: "one" },
    { projectKey: "proj", identifier: "two" },
    { projectKey: "proj", identifier: "gone" },
  ],
};
const labels = (identifier: string) => ({
  "aethera.type": "minecraft",
  "aethera.project": "proj",
  "aethera.identifier": identifier,
});

let dir: string;
let now: number;

function fakeHost() {
  const containers = [
    { id: A, name: "aethera-mc-proj-one", image: "x", state: "exited", status: "Exited", ports: [], created: 1 },
    { id: B, name: "aethera-mc-proj-two", image: "x", state: "running", status: "Up", ports: [], created: 1 },
  ];
  return {
    containers: {
      list: vi.fn(async () => containers),
      inspect: vi.fn(async (id: string) => ({ state: null, labels: labels(id === A ? "one" : "two") })),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      watchEvents: vi.fn(),
    },
  } as unknown as Host & { containers: Record<string, ReturnType<typeof vi.fn>> };
}

function die(containerId: string, at: number, exitCode = 1): HostContainerEvent {
  return { action: "die", containerId, attributes: { ...labels("one"), exitCode: String(exitCode) }, time: at };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-alone-"));
  now = 1_800_000_000_000;
});

afterEach(async () => {
  // What a test left running may still put a file there: removed again until it is gone.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("the list a runner acts on alone", () => {
  it("is checked: a crash rule in range, servers by name only", () => {
    expect(parseAutonomyList(LIST)).toEqual(LIST);
    expect(() => parseAutonomyList({ ...LIST, crash: { limit: 0, gapMs: 1000 } })).toThrow();
    expect(() => parseAutonomyList({ ...LIST, servers: [{ projectKey: "..", identifier: "x" }] })).toThrow();
    expect(() => parseAutonomyList({ ...LIST, servers: [{ projectKey: "p", identifier: "x", path: "/" }] })).toThrow();
    expect(() => parseAutonomyList({ ...LIST, run: "rm -rf /" })).toThrow();
  });

  it("survives a restart of the runner, on the node's disk", async () => {
    const host = fakeHost();
    const first = new Autonomy({ dir, host });
    await first.setList(LIST);
    const second = new Autonomy({ dir, host });
    await second.load();
    expect(second.list).toEqual(LIST);
  });

  it("is started over, not trusted, when its file is damaged", async () => {
    await writeFile(path.join(dir, "autonomy.json"), JSON.stringify({ list: { crash: "x" }, bootId: null, items: [] }));
    const logs: string[] = [];
    const a = new Autonomy({ dir, host: fakeHost(), log: (l) => logs.push(l) });
    await a.load();
    expect(a.list).toBeNull();
    expect(logs.join()).toMatch(/damaged/);
  });
});

describe("after the node booted", () => {
  it("starts the stopped servers on the list, says which have no container, and keeps it for the panel", async () => {
    const host = fakeHost();
    let boot = "boot-1";
    const make = () => new Autonomy({ dir, host, bootId: async () => boot, now: () => now });

    const a = make();
    await a.setList(LIST);
    // The first boot it sees (just enrolled) is only noted.
    await a.bootStart();
    expect(host.containers.start).not.toHaveBeenCalled();

    boot = "boot-2";
    const b = make();
    await b.load();
    await b.bootStart();
    expect(host.containers.start).toHaveBeenCalledTimes(1);
    expect(host.containers.start).toHaveBeenCalledWith(A);
    expect(b.pending().map((i) => i.type)).toEqual(["boot-started", "boot-missing", "booted"]);

    // Once per boot, also across a restart of the runner.
    const c = make();
    await c.load();
    await c.bootStart();
    expect(host.containers.start).toHaveBeenCalledTimes(1);
    expect(c.pending()).toHaveLength(3);

    await c.taken(c.pending().map((i) => i.id));
    const d = make();
    await d.load();
    expect(d.pending()).toEqual([]);
  });

  it("starts nothing without a list", async () => {
    const host = fakeHost();
    let boot = "boot-1";
    const a = new Autonomy({ dir, host, bootId: async () => boot });
    await a.bootStart();
    boot = "boot-2";
    await a.bootStart();
    expect(host.containers.start).not.toHaveBeenCalled();
  });
});

describe("a server that keeps crashing", () => {
  it("is stopped after the third crash in a row the panel did not get, and that is kept for the panel", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    for (let i = 0; i < 3; i++) {
      const event = die(A, now + i * 60_000);
      a.observe(event);
      await a.alone(event);
    }
    expect(host.containers.stop).toHaveBeenCalledTimes(1);
    expect(host.containers.stop).toHaveBeenCalledWith(A, expect.any(Number));
    const [item] = a.pending();
    expect(item).toMatchObject({ type: "crash-stopped", server: { projectKey: "proj", identifier: "one" }, count: 3 });

    const kept = JSON.parse(await readFile(path.join(dir, "autonomy.json"), "utf-8"));
    expect(kept.items).toHaveLength(1);
  });

  it("is the panel's to stop while the panel gets its crashes", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    for (let i = 0; i < 3; i++) a.observe(die(A, now + i * 60_000));
    expect(host.containers.stop).not.toHaveBeenCalled();
  });

  it("is not counted for a stop that was asked for, a clean exit, or crashes too far apart", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    const run = async (event: HostContainerEvent) => {
      a.observe(event);
      await a.alone(event);
    };
    await run(die(A, now));
    await run({ action: "kill", containerId: A, attributes: labels("one"), time: now + 1 });
    await run(die(A, now + 2));
    // Handed to the panel: one the panel did not get is kept stopped (below).
    a.observe(die(A, now + 3, 0));
    await run(die(A, now + 4));
    await run(die(A, now + 4 + CRASH_STREAK_GAP_MS + 1));
    expect(host.containers.stop).not.toHaveBeenCalled();
  });

  it("starts a new row after the panel stopped it and started it again", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    // Three crashes the panel got; the panel stops the container (asked) and starts it later.
    for (let i = 0; i < 3; i++) a.observe(die(A, now + i * 1000));
    a.observe({ action: "kill", containerId: A, attributes: labels("one"), time: now + 3000 });
    a.observe(die(A, now + 3001, 0));
    // Now the panel cannot be reached: one crash is not a row of three.
    const event = die(A, now + 10_000);
    a.observe(event);
    await a.alone(event);
    expect(host.containers.stop).not.toHaveBeenCalled();
  });

  it("is acted on when handing its crash to the panel failed", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    const reporter = new EventReporter({ host, autonomy: a });
    reporter.setConnected(true);
    for (let i = 0; i < 3; i++) reporter.take(die(A, now + i * 1000));
    await reporter.flush(async () => {
      throw new Error("the panel is gone");
    });
    await vi.waitFor(() => expect(host.containers.stop).toHaveBeenCalledTimes(1));
  });

  it("is handed to the panel, not stopped, while the panel takes the events", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    const reporter = new EventReporter({ host, autonomy: a });
    reporter.setConnected(true);
    for (let i = 0; i < 3; i++) reporter.take(die(A, now + i * 1000));
    const posted: unknown[] = [];
    await reporter.flush(async (body) => {
      posted.push(...body.events);
    });
    expect(posted).toHaveLength(3);
    expect(host.containers.stop).not.toHaveBeenCalled();
  });
});

describe("a server stopped from inside it (a /stop typed in the game) while the panel cannot be reached", () => {
  // The panel's own rule: a clean exit that nobody asked for is a stop, and
  // the server stays stopped. Left to Docker, its restart policy brings the
  // server back and the /stop is lost.
  const clean = (at: number) => die(A, at, 0);

  it("is kept stopped by the runner, and that is kept for the panel", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);

    const event = clean(now);
    a.observe(event);
    await a.alone(event);

    expect(host.containers.stop).toHaveBeenCalledTimes(1);
    expect(host.containers.stop).toHaveBeenCalledWith(A, expect.any(Number));
    expect(a.pending()).toEqual([
      { id: expect.any(String), type: "clean-stopped", at: now, server: { projectKey: "proj", identifier: "one" }, containerId: A },
    ]);
    const kept = JSON.parse(await readFile(path.join(dir, "autonomy.json"), "utf-8"));
    expect(kept.items).toEqual(a.pending());
  });

  it("is the panel's to stop while the panel gets its events", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    const reporter = new EventReporter({ host, autonomy: a });
    reporter.setConnected(true);
    reporter.take(clean(now));
    await reporter.flush(async () => {});

    expect(host.containers.stop).not.toHaveBeenCalled();
    expect(a.pending()).toEqual([]);
  });

  it("is kept stopped when handing its exit to the panel failed", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    const reporter = new EventReporter({ host, autonomy: a });
    reporter.setConnected(true);
    reporter.take(clean(now));
    await reporter.flush(async () => {
      throw new Error("the panel is gone");
    });

    await vi.waitFor(() => expect(host.containers.stop).toHaveBeenCalledTimes(1));
  });

  it("is not a stop from inside when the exit was asked for, or the server ran out of memory", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    const run = async (event: HostContainerEvent) => {
      a.observe(event);
      await a.alone(event);
    };
    // A stop the panel, a user or this runner asked for: Docker leaves that container down.
    await run({ action: "kill", containerId: A, attributes: labels("one"), time: now });
    await run(clean(now + 1));
    // Out of memory: a crash, counted as one.
    await run({ action: "oom", containerId: A, attributes: labels("one"), time: now + 2 });
    await run(clean(now + 3));

    expect(host.containers.stop).not.toHaveBeenCalled();
    expect(a.pending()).toEqual([]);
  });

  it("is left to Docker by a runner the panel has not given its rules yet", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });

    const event = clean(now);
    a.observe(event);
    await a.alone(event);

    expect(host.containers.stop).not.toHaveBeenCalled();
  });

  it("is not kept for the panel when the stop failed: the panel's compare finds the server as it is", async () => {
    const host = fakeHost();
    vi.mocked(host.containers.stop).mockRejectedValueOnce(new Error("Docker is busy"));
    const lines: string[] = [];
    const a = new Autonomy({ dir, host, now: () => now, log: (line) => lines.push(line) });
    await a.setList(LIST);

    const event = clean(now);
    a.observe(event);
    await a.alone(event);

    expect(a.pending()).toEqual([]);
    expect(lines.join("\n")).toMatch(/Could not keep proj\/one stopped.*Docker is busy/);
  });

  it.each([
    ["not running (Docker did not start it again)", { code: "CONTAINER_ALREADY_STOPPED" }],
    ["gone", { code: "CONTAINER_NOT_FOUND" }],
  ])("is kept for the panel when the stop finds it %s: it is stopped already", async (_, refusal) => {
    // Unreported, the panel's compare would take the exit its own stop never
    // asked for as a crash, and leave the server in error.
    const host = fakeHost();
    vi.mocked(host.containers.stop).mockRejectedValueOnce(Object.assign(new Error("nothing to stop"), refusal));
    const lines: string[] = [];
    const a = new Autonomy({ dir, host, now: () => now, log: (line) => lines.push(line) });
    await a.setList(LIST);

    const event = clean(now);
    a.observe(event);
    await a.alone(event);

    expect(a.pending()).toEqual([
      { id: expect.any(String), type: "clean-stopped", at: now, server: { projectKey: "proj", identifier: "one" }, containerId: A },
    ]);
    expect(lines.join("\n")).not.toMatch(/Could not keep/);
  });

  it("is told apart from its own stop's exit, which comes after a kill", async () => {
    const host = fakeHost();
    const a = new Autonomy({ dir, host, now: () => now });
    await a.setList(LIST);
    const run = async (event: HostContainerEvent) => {
      a.observe(event);
      await a.alone(event);
    };
    await run(clean(now));
    // Docker restarted it; the runner's stop signals it, and it exits again.
    await run({ action: "kill", containerId: A, attributes: labels("one"), time: now + 5_000 });
    await run(clean(now + 6_000));

    expect(host.containers.stop).toHaveBeenCalledTimes(1);
    expect(a.pending()).toHaveLength(1);
  });
});

describe("the streams a runner keeps for the panel", () => {
  const handle = () => ({ stop: vi.fn<() => void>() }) satisfies StreamHandle;
  const line = (message: string) => ({ stream: "stdout" as const, message, timestamp: "2026-12-06T10:00:00Z" });
  const ID = "S".repeat(22);

  it("keep at most so much of a stream, dropping the oldest", async () => {
    const streams = new RunnerStreams({ bufferBytes: 10_000 });
    let feed!: Parameters<Parameters<RunnerStreams["open"]>[1]>[0];
    await streams.open(ID, async (f) => {
      feed = f;
      return handle();
    });
    for (let i = 0; i < 1000; i++) feed.line(line(`line ${i} ${"x".repeat(80)}`));
    const { items } = streams.take();
    const lines = items[0].lines!;
    expect(lines.length).toBeLessThan(150);
    expect(lines.at(-1)!.message).toMatch(/^line 999 /);
  });

  it("send an end once and then forget the stream", async () => {
    const streams = new RunnerStreams();
    let feed!: Parameters<Parameters<RunnerStreams["open"]>[1]>[0];
    await streams.open(ID, async (f) => {
      feed = f;
      return handle();
    });
    feed.line(line("last"));
    feed.end("The container is gone");
    expect(streams.take()).toEqual({ items: [{ stream: ID, lines: [line("last")], end: "The container is gone" }], alive: [] });
    expect(streams.take()).toEqual({ items: [], alive: [] });
  });

  it("refuse a stream more than they may hold, and one already open", async () => {
    const streams = new RunnerStreams({ max: 2 });
    await streams.open("A".repeat(22), async () => handle());
    await expect(streams.open("A".repeat(22), async () => handle())).rejects.toMatchObject({ code: "REFUSED" });
    await streams.open("B".repeat(22), async () => handle());
    await expect(streams.open("C".repeat(22), async () => handle())).rejects.toMatchObject({ code: "TOO_LARGE" });
  });

  it("stop what they follow when told to, and when the connection ends", async () => {
    const streams = new RunnerStreams();
    const one = handle();
    const two = handle();
    await streams.open("A".repeat(22), async () => one);
    await streams.open("B".repeat(22), async () => two);
    streams.stop("A".repeat(22));
    expect(one.stop).toHaveBeenCalled();
    expect(streams.ids()).toEqual(["B".repeat(22)]);
    streams.stopAll();
    expect(two.stop).toHaveBeenCalled();
  });

  it("push at most a body's worth at a time", async () => {
    const streams = new RunnerStreams();
    let feed!: Parameters<Parameters<RunnerStreams["open"]>[1]>[0];
    await streams.open(ID, async (f) => {
      feed = f;
      return handle();
    });
    for (let i = 0; i < 200; i++) feed.line(line("y".repeat(10_000)));
    const first = streams.take(100_000);
    expect(first.items[0].lines!.length).toBeLessThan(11);
    expect(streams.hasData()).toBe(true);
  });
});
