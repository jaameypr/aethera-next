import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import type { CloudnetConfig } from "@/host/cloudnet/config";
import { parseCapacity } from "@/host/protocol/messages";
import { OUTSIDE_PORTS_MAX, parseHostMetrics } from "@/host/protocol/cloudnet";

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

const { capacity, hostMetrics, listenersOf, localPortUse, memAvailable, unitMemory, wallsState, HOST_METRICS_MAX_MS, WALLS_FILE } = await import("@/host/cloudnet/metrics");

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

// Recorded on Debian 12: the uid is the 8th column, the port is hex, 0A is a listener.
const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0582 00000000:0000 0A 00000000:00000000 00:00000000 00000000   850        0 35421 1 0000000000000000 100 0 0 10 0
   1: 010011AC:AF96 00000000:0000 0A 00000000:00000000 00:00000000 00000000   850        0 35422 1 0000000000000000 100 0 0 10 0
   2: 0100007F:6989 00000000:0000 0A 00000000:00000000 00:00000000 00000000   999        0 35423 1 0000000000000000 100 0 0 10 0
   3: 0100007F:A2B4 0100007F:0582 01 00000000:00000000 00:00000000 00000000   850        0 35424 1 0000000000000000 20 4 30 10 -1
`;
const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:63DD 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000   850        0 35425 1 0000000000000000 100 0 0 10 0
   1: 0000000000000000FFFF00000100007F:AF9B 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000   850        0 35426 1 0000000000000000 100 0 0 10 0
   2: 0000000000000000FFFF00000100007F:0AFC 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000   850        0 35427 1 0000000000000000 100 0 0 10 0
`;

describe("on the panel's own machine", () => {
  let dir: string;
  const table = async (tcp: string, tcp6?: string) => {
    await mkdir(path.join(dir, "net"), { recursive: true });
    await writeFile(path.join(dir, "net", "tcp"), tcp);
    if (tcp6 !== undefined) await writeFile(path.join(dir, "net", "tcp6"), tcp6);
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "aethera-local-use-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("the ports one user listens on are read from /proc/net, IPv4 and IPv6, and no one else's", async () => {
    await table(TCP, TCP6);
    expect(await listenersOf(850, dir)).toEqual([1410, 2812, 25565, 44950, 44955]);
    expect(await listenersOf(999, dir)).toEqual([27017]);
    expect(await listenersOf(0, dir)).toEqual([]);
    await rm(path.join(dir, "net"), { recursive: true });
    expect(await listenersOf(850, dir)).toEqual([]);
  });

  it("names what CloudNet's user listens on outside its ports, and not the ports it has", async () => {
    // The folder's owner is CloudNet's user: here whoever runs the tests.
    const { uid } = await stat(dir);
    await table(TCP.replaceAll("   850 ", `   ${uid} `), TCP6.replaceAll("   850 ", `   ${uid} `));
    const local = { servicePorts: [44955, 45954] as [number, number], memoryMaxMb: 4096, proxyAddress: "172.17.0.1" };
    const config = { cloudnetDir: dir, proxyPort: 44950, local } as CloudnetConfig;
    expect(await localPortUse(config, local, dir)).toEqual({
      proxyPort: 44950,
      servicePorts: [44955, 45954],
      proxyAddress: "172.17.0.1",
      // Where the folder is root's (or Windows says no owner), none is told.
      outside: uid === 0 ? [] : [25565],
    });
    const rows = Array.from({ length: 100 }, (_, i) => TCP.split("\n")[1].replace(":0582", `:${(30000 + i).toString(16).toUpperCase()}`));
    await table(["head", ...rows].join("\n").replaceAll("   850 ", `   ${uid} `), "");
    expect((await localPortUse(config, local, dir)).outside).toHaveLength(uid === 0 ? 0 : OUTSIDE_PORTS_MAX);
  });

  it("tells whether the rules around CloudNet were there a moment ago, by root's word alone", async () => {
    expect(WALLS_FILE).toBe(path.join("/var/lib/aethera/cloudnet-helper", "walls.json"));
    const file = path.join(dir, "walls.json");
    const now = 2_000_000_000_000;
    const said = async (text: string) => {
      await writeFile(file, text);
      return wallsState(file, now);
    };
    expect(await wallsState(file, now)).toEqual({ state: "unknown", lostAt: null });
    expect(await said('{"ok":true,"at":1999999990,"lostAt":null}\n')).toEqual({ state: "kept", lostAt: null });
    expect(await said('{"ok":true,"at":1999999990,"lostAt":1999990000}\n')).toEqual({ state: "kept", lostAt: 1999990000 });
    expect(await said('{"ok":false,"at":1999999990,"lostAt":null}\n')).toEqual({ state: "failed", lostAt: null });
    // Nothing looked after them for minutes: the timer is off, or hangs.
    expect(await said('{"ok":true,"at":1999999000,"lostAt":1999990000}\n')).toEqual({ state: "unknown", lostAt: 1999990000 });
    for (const text of ["", "{}", '{"ok":true,"at":1999999990}', '{"ok":"true","at":1999999990,"lostAt":null}', " ".repeat(2000)]) {
      expect(await said(text), text.slice(0, 60)).toEqual({ state: "unknown", lostAt: null });
    }
  });

  it("reads the unit's memory and its limit, and names none where either is not said", async () => {
    expect(await unitMemory(dir)).toBeNull();
    await writeFile(path.join(dir, "memory.current"), "1073741824\n");
    expect(await unitMemory(dir)).toBeNull();
    await writeFile(path.join(dir, "memory.max"), "max\n");
    expect(await unitMemory(dir)).toBeNull();
    await writeFile(path.join(dir, "memory.max"), "4294967296\n");
    expect(await unitMemory(dir)).toEqual({ maxBytes: 4294967296, usedBytes: 1073741824 });
  });
});
