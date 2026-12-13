import { describe, it, expect } from "vitest";
import os from "node:os";
import { parseCapacity } from "@/host/protocol/messages";
import { parseHostMetrics } from "@/host/protocol/cloudnet";
import { capacity, hostMetrics, memAvailable } from "@/host/cloudnet/metrics";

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
