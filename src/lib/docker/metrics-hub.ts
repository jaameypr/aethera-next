import "server-only";

import { streamMetrics, type ContainerMetrics } from "@pruefertit/docker-orchestrator";
import { getDockerClient } from "@/lib/docker/orchestrator";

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
  __aetheraMetricsHubs?: Map<string, Hub>;
};
const hubs = (registry.__aetheraMetricsHubs ??= new Map<string, Hub>());

/**
 * Turns a Docker sample into a frame, or null for a sample that carries no
 * measurement: Docker keeps sending empty samples while a container is down
 * (stopped, or between a crash and its restart).
 */
export function toFrame(metrics: ContainerMetrics, cpuLimit?: number): MetricsFrame | null {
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

function end(containerId: string, hub: Hub, reason: string): void {
  if (hub.ended) return;
  hub.ended = true;
  if (hub.linger) clearTimeout(hub.linger);
  if (hubs.get(containerId) === hub) hubs.delete(containerId);

  hub.stop?.();
  for (const subscriber of [...hub.subscribers]) subscriber.onEnd(reason);
  hub.subscribers.clear();
}

function open(containerId: string, cpuLimit?: number): Hub {
  const hub: Hub = {
    history: [],
    subscribers: new Set(),
    stop: null,
    linger: null,
    ended: false,
  };
  hubs.set(containerId, hub);

  void (async () => {
    try {
      const docker = await getDockerClient();
      const stream = await streamMetrics(docker, containerId);
      if (hub.ended) {
        stream.stop();
        return;
      }
      hub.stop = () => stream.stop();

      stream.on("data", (metrics) => {
        const frame = toFrame(metrics, cpuLimit);
        if (!frame) return;

        hub.history.push(frame);
        if (hub.history.length > HISTORY_MAX) hub.history.shift();
        for (const subscriber of [...hub.subscribers]) subscriber.onFrame(frame);
      });
      stream.on("error", (err) => {
        hub.stop = null; // the stream is already broken; nothing to stop
        end(containerId, hub, err instanceof Error ? err.message : "metrics stream failed");
      });
      stream.on("end", () => {
        hub.stop = null;
        end(containerId, hub, "container is gone");
      });
    } catch (err) {
      end(containerId, hub, err instanceof Error ? err.message : "metrics unavailable");
    }
  })();

  return hub;
}

/**
 * Starts receiving a container's metrics. Returns the samples collected so
 * far (oldest first) and a function to stop receiving.
 *
 * @param cpuLimit CPU cores the server is limited to, if it is limited
 */
export function subscribeMetrics(
  containerId: string,
  subscriber: MetricsSubscriber,
  cpuLimit?: number,
): { history: MetricsFrame[]; unsubscribe: () => void } {
  const hub = hubs.get(containerId) ?? open(containerId, cpuLimit);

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
        end(containerId, hub, "no viewers");
      }, LINGER_MS);
      hub.linger.unref?.();
    },
  };
}
