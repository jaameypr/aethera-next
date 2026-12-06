import "server-only";

import { getLocalHost, type Host } from "@/lib/hosts";

/**
 * One Docker stats stream per container, shared by everyone watching it.
 *
 * Each viewer used to open a stream of their own, and all of them appended to
 * one shared history: with two viewers (or the two widgets of one page) every
 * sample was stored twice, and the history was replayed to the next viewer
 * however old it was. Here a single reader fills the history, and the stream
 * and its history go away shortly after the last viewer leaves.
 */

export interface MetricsFrame {
  ts: string;
  /** Percent of the CPU the server may use: 100 = all of its cores busy */
  cpu: number;
  ramUsed: number;
  ramLimit: number;
  ramPct: number;
}

/** One sample of a container's use of CPU and memory. */
export interface MetricsSample {
  timestamp: Date;
  cpu: { percent: number; cores: number };
  memory: { usedBytes: number; limitBytes: number; percent: number };
}

export interface MetricsSubscriber {
  onFrame(frame: MetricsFrame): void;
  /** The stream is over (container removed, Docker unreachable). */
  onEnd(reason: string): void;
}

const HISTORY_MAX = 60;
/** Keeps the stream alive across a reload or a quick reconnect. */
const LINGER_MS = 15_000;

interface Hub {
  history: MetricsFrame[];
  subscribers: Set<MetricsSubscriber>;
  stop: (() => void) | null;
  linger: ReturnType<typeof setTimeout> | null;
  ended: boolean;
}

const registry = globalThis as typeof globalThis & {
  __aetheraMetricsHubsV2?: Map<string, Hub>;
};
const hubs = (registry.__aetheraMetricsHubsV2 ??= new Map<string, Hub>());

/**
 * Turns a Docker sample into a frame, or null for a sample that carries no
 * measurement: Docker keeps sending empty samples while a container is down
 * (stopped, or between a crash and its restart).
 */
export function toFrame(metrics: MetricsSample, cpuLimit?: number): MetricsFrame | null {
  const { percent, cores } = metrics.cpu;
  const { usedBytes, limitBytes } = metrics.memory;
  if (!Number.isFinite(percent) || !Number.isFinite(usedBytes) || !(limitBytes > 0)) {
    return null;
  }

  // Docker reports CPU as percent of one core (400 = four cores busy). Scale
  // it to what this server may use, so the number reads like the RAM one.
  const available = cpuLimit && cpuLimit > 0 ? cpuLimit : cores || 1;
  const cpu = Math.min(100, Math.max(0, percent / available));

  return {
    ts: metrics.timestamp.toISOString(),
    cpu: Math.round(cpu * 10) / 10,
    ramUsed: usedBytes,
    ramLimit: limitBytes,
    ramPct: Math.min(100, Math.max(0, metrics.memory.percent)),
  };
}

/**
 * A hub per host and container: a container id is Docker's, unique on its
 * machine only, and two nodes may well have the same one.
 */
const hubKey = (host: Host, containerId: string) => `${host.id}:${containerId}`;

function end(key: string, hub: Hub, reason: string): void {
  if (hub.ended) return;
  hub.ended = true;
  if (hub.linger) clearTimeout(hub.linger);
  if (hubs.get(key) === hub) hubs.delete(key);

  hub.stop?.();
  for (const subscriber of [...hub.subscribers]) subscriber.onEnd(reason);
  hub.subscribers.clear();
}

function open(containerId: string, cpuLimit: number | undefined, host: Host): Hub {
  const hub: Hub = {
    history: [],
    subscribers: new Set(),
    stop: null,
    linger: null,
    ended: false,
  };
  const key = hubKey(host, containerId);
  hubs.set(key, hub);

  void (async () => {
    try {
      const stream = await host.containers.followMetrics(containerId, {
        onMetrics: (metrics) => {
          const frame = toFrame(
            { timestamp: new Date(metrics.time), cpu: metrics.cpu, memory: metrics.memory },
            cpuLimit,
          );
          if (!frame) return;

          hub.history.push(frame);
          if (hub.history.length > HISTORY_MAX) hub.history.shift();
          for (const subscriber of [...hub.subscribers]) subscriber.onFrame(frame);
        },
        onError: (err) => {
          hub.stop = null; // the stream is already broken; nothing to stop
          end(key, hub, err instanceof Error ? err.message : "metrics stream failed");
        },
        onEnd: () => {
          hub.stop = null;
          end(key, hub, "container is gone");
        },
      });
      if (hub.ended) {
        stream.stop();
        return;
      }
      hub.stop = () => stream.stop();
    } catch (err) {
      end(key, hub, err instanceof Error ? err.message : "metrics unavailable");
    }
  })();

  return hub;
}

/**
 * Starts receiving a container's metrics. Returns the samples collected so
 * far (oldest first) and a function to stop receiving.
 *
 * @param cpuLimit CPU cores the server is limited to, if it is limited
 * @param host the host the container is on
 */
export function subscribeMetrics(
  containerId: string,
  subscriber: MetricsSubscriber,
  cpuLimit?: number,
  host: Host = getLocalHost(),
): { history: MetricsFrame[]; unsubscribe: () => void } {
  const key = hubKey(host, containerId);
  const hub = hubs.get(key) ?? open(containerId, cpuLimit, host);

  if (hub.linger) {
    clearTimeout(hub.linger);
    hub.linger = null;
  }
  hub.subscribers.add(subscriber);

  return {
    history: [...hub.history],
    unsubscribe() {
      if (!hub.subscribers.delete(subscriber)) return;
      if (hub.subscribers.size > 0 || hub.ended) return;

      hub.linger = setTimeout(() => {
        hub.subscribers.clear(); // nobody to tell
        end(key, hub, "no viewers");
      }, LINGER_MS);
      hub.linger.unref?.();
    },
  };
}
