import os from "node:os";
import { readFile, statfs } from "node:fs/promises";
import type { HostMetrics } from "../protocol/cloudnet";
import type { parseCapacity } from "../protocol/messages";

/**
 * What a CloudNet node says of its machine: `cloudnet.hostMetrics`, and
 * `node.capacity` in the shape every node answers it in. Read from the
 * system only: no command, no Docker.
 */

/** What every node answers to node.capacity (types.ts, HostCapacity). */
type HostCapacity = ReturnType<typeof parseCapacity>;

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

/** The size and free space of the file system `dir` is on. Throws if it is not there. */
async function disk(dir: string): Promise<{ total: number; free: number }> {
  const fs = await statfs(dir);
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
