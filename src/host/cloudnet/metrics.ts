import os from "node:os";
import { readFile, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { OUTSIDE_PORTS_MAX, type HostMetrics, type LocalPortUse, type WallsState } from "../protocol/cloudnet";
import type { parseCapacity } from "../protocol/messages";
import { isCloudnetLocalPort } from "../rules/local-node";
import { readSmall, type CloudnetConfig, type LocalConfig } from "./config";
import { HELPER_STATE_DIR } from "./helper/ports";

/**
 * What a CloudNet node says of its machine: `cloudnet.hostMetrics`, and
 * `node.capacity` in the shape every node answers it in. Read from the
 * system only: no command, no Docker.
 */

/** What every node answers to node.capacity (types.ts, HostCapacity). */
type HostCapacity = ReturnType<typeof parseCapacity>;

/**
 * The most the disk's figures take: statfs on a file system that hangs
 * never ends. Well inside the panel's 30 s for cloudnet.hostMetrics and
 * node.capacity (messages.ts).
 */
export const HOST_METRICS_MAX_MS = 10_000;

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms);
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** MemAvailable of /proc/meminfo in bytes, or null where it does not say. */
export function memAvailable(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d{1,15}) kB$/m.exec(meminfo);
  return match ? Number(match[1]) * 1024 : null;
}

/** The memory a new process could have: MemAvailable, or what the system calls free where there is none. */
async function availableMemory(total: number): Promise<number> {
  let available: number | null = null;
  try {
    available = memAvailable(await readFile("/proc/meminfo", "utf-8"));
  } catch {
    // not Linux, or no /proc: the free memory below
  }
  return Math.min(available ?? os.freemem(), total);
}

function cores(): number {
  return os.cpus().length || os.availableParallelism();
}

/** The size and free space of the file system `dir` is on, within HOST_METRICS_MAX_MS. Throws if it is not there. */
export async function disk(dir: string): Promise<{ total: number; free: number }> {
  const fs = await within(statfs(dir), HOST_METRICS_MAX_MS, "The file system of CloudNet's folder");
  return { total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
}

/** The machine's metrics, with the disk of `dir` (CloudNet's folder). */
export async function hostMetrics(dir: string): Promise<HostMetrics> {
  const total = os.totalmem();
  const [available, space] = await Promise.all([availableMemory(total), disk(dir)]);
  const [one, five, fifteen] = os.loadavg();
  return {
    cores: cores(),
    load: [one, five, fifteen],
    memory: { total, available },
    disk: space,
    uptimeSeconds: Math.floor(os.uptime()),
  };
}

/** What the node has room for: its memory, cores and the disk of `dir`; a CloudNet node keeps no backups. */
export async function capacity(dir: string): Promise<HostCapacity> {
  const total = os.totalmem();
  const [free, data] = await Promise.all([availableMemory(total), disk(dir).catch(() => null)]);
  return { memory: { total, free }, cores: cores(), disk: { data, backup: null } };
}

// ---------------------------------------------------------------------------
// On the panel's own machine (#64): what CloudNet uses of it
// ---------------------------------------------------------------------------

/** The state of a listening socket in /proc/net/tcp (include/net/tcp_states.h, TCP_LISTEN). */
const LISTENING = "0A";

/** The tcp ports processes of `uid` listen on, over IPv4 and IPv6, sorted. A table that is not there has none. */
export async function listenersOf(uid: number, proc = "/proc"): Promise<number[]> {
  const ports = new Set<number>();
  for (const table of ["tcp", "tcp6"]) {
    const text = await readFile(`${proc}/net/${table}`, "utf-8").catch(() => "");
    for (const line of text.split("\n").slice(1)) {
      // sl, local address:port, remote, state, queues, timer, retransmits, uid, ...
      const [, at, , state, , , , owner] = line.trim().split(/\s+/);
      if (state !== LISTENING || owner !== String(uid)) continue;
      const port = /:([0-9A-F]{4})$/.exec(at ?? "");
      if (port) ports.add(parseInt(port[1], 16));
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * The ports CloudNet has there, and the tcp ports its processes listen on
 * besides them: a server of the panel may have one of those, stopped now. The
 * processes are told by their user, the owner of CloudNet's folder.
 */
export async function localPortUse(c: CloudnetConfig, local: LocalConfig, proc?: string): Promise<LocalPortUse> {
  const { uid } = await stat(c.cloudnetDir);
  // Root's folder is no CloudNet user's: nothing can be told by it.
  const listening = uid === 0 ? [] : await listenersOf(uid, proc);
  const its = { proxyPort: c.proxyPort, servicePorts: local.servicePorts };
  return {
    proxyPort: c.proxyPort,
    servicePorts: [local.servicePorts[0], local.servicePorts[1]],
    proxyAddress: local.proxyAddress,
    outside: listening.filter((port) => !isCloudnetLocalPort(its, port, "tcp")).slice(0, OUTSIDE_PORTS_MAX),
  };
}

/** Root's word on the rules around CloudNet: written each time they are loaded again (walls.sh of the install). */
export const WALLS_FILE = path.join(HELPER_STATE_DIR, "walls.json");
/** Several of the half minutes after which they are loaded again. */
const WALLS_STALE_S = 180;

/** Whether the rules around CloudNet were there a moment ago. */
export async function wallsState(file = WALLS_FILE, now = Date.now()): Promise<WallsState> {
  const text = await readSmall(file, 1024).then((read) => read.text, () => "");
  const said = /^\{"ok":(true|false),"at":(\d{1,12}),"lostAt":(null|\d{1,12})\}\s*$/.exec(text);
  if (!said) return { state: "unknown", lostAt: null };
  const [, ok, at, lost] = said;
  const stale = Math.abs(now / 1000 - Number(at)) > WALLS_STALE_S;
  return { state: stale ? "unknown" : ok === "true" ? "kept" : "failed", lostAt: lost === "null" ? null : Number(lost) };
}

/** The memory all of CloudNet's work has and may have at most (its slice), or null where the system does not say (or sets no limit). */
export async function unitMemory(
  cgroup = "/sys/fs/cgroup/system.slice/system-aethera.slice",
): Promise<{ maxBytes: number; usedBytes: number } | null> {
  const bytes = async (file: string) => {
    const text = await readFile(`${cgroup}/${file}`, "utf-8").catch(() => "");
    return /^\d{1,15}$/.test(text.trim()) ? Number(text.trim()) : null;
  };
  const [maxBytes, usedBytes] = await Promise.all([bytes("memory.max"), bytes("memory.current")]);
  return maxBytes === null || usedBytes === null ? null : { maxBytes, usedBytes };
}
