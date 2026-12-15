import { describe, it, expect, vi, afterEach } from "vitest";
import os from "node:os";
import { parseCapacity } from "@/host/protocol/messages";
import { parseHostMetrics } from "@/host/protocol/cloudnet";

const fsState = vi.hoisted(() => ({ hang: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // A file system that hangs (a dead network mount): statfs never returns.
    statfs: ((...args: Parameters<typeof actual.statfs>) =>
      fsState.hang ? new Promise(() => {}) : actual.statfs(...args)) as typeof actual.statfs,
  };
});

const { capacity, hostMetrics, memAvailable, HOST_METRICS_MAX_MS } = await import("@/host/cloudnet/metrics");

afterEach(() => {
  fsState.hang = false;
  vi.useRealTimers();
});

// What a CloudNet node says of its machine: cores, load, memory (what is
// available, as /proc/meminfo says), the disk of CloudNet's folder and the
// uptime; and its capacity in the shape every node answers node.capacity in.

describe("the host's metrics", () => {
  it("are what the panel takes", async () => {
    const metrics = await hostMetrics(os.tmpdir());
    expect(parseHostMetrics(metrics)).toEqual(metrics);
    expect(metrics.cores).toBeGreaterThanOrEqual(1);
    expect(metrics.memory.total).toBe(os.totalmem());
    expect(metrics.disk.total).toBeGreaterThan(0);
    expect(Number.isInteger(metrics.uptimeSeconds)).toBe(true);
  });

  it("fail for a folder that is not there", async () => {
    await expect(hostMetrics("/no/such/folder/aethera")).rejects.toThrow();
  });

  it(`fail after ${10} s when the disk's file system does not answer, and capacity names no disk then`, async () => {
    expect(HOST_METRICS_MAX_MS).toBe(10_000);
    fsState.hang = true;
    vi.useFakeTimers();
    const metrics = hostMetrics(os.tmpdir()).catch((e: unknown) => e);
    const room = capacity(os.tmpdir());
    await vi.advanceTimersByTimeAsync(HOST_METRICS_MAX_MS - 1);
    let settled = false;
    void metrics.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await metrics).toMatchObject({ message: expect.stringMatching(/did not answer within 10 s/) });
    expect((await room).disk.data).toBeNull();
  });

  it("take MemAvailable from /proc/meminfo, in bytes, and nothing else", () => {
    const meminfo = "MemTotal:       16303424 kB\nMemFree:         1033480 kB\nMemAvailable:    9876543 kB\nBuffers:          123 kB\n";
    expect(memAvailable(meminfo)).toBe(9_876_543 * 1024);
    expect(memAvailable("MemTotal: 1 kB\n")).toBeNull();
    expect(memAvailable("MemAvailable: lots kB\n")).toBeNull();
    expect(memAvailable("")).toBeNull();
  });
});

describe("the capacity of a CloudNet node", () => {
  it("is in the shape of node.capacity, with no backup disk", async () => {
    const said = await capacity(os.tmpdir());
    expect(parseCapacity(said)).toEqual(said);
    expect(said.disk.backup).toBeNull();
    expect(said.disk.data).not.toBeNull();
  });

  it("names no disk for a folder that is not there", async () => {
    expect((await capacity("/no/such/folder/aethera")).disk.data).toBeNull();
  });
});
