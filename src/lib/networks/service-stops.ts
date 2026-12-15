import "server-only";

import { serviceNow, setLifecycle } from "./service-client";
import { markEntry } from "./service-log";
import type { ServiceView } from "./service-types";
import type { NetworkServiceState } from "./state-types";

/**
 * The stops under way (#59). A service is stopped by its own command, which
 * its console takes at once and which may need a minute: until its process
 * has ended, CloudNet goes on saying that it runs. So the panel keeps in mind
 * that it was told to stop, looks once a second whether it has, starts it
 * again for a restart, and marks the entries in the network's log.
 *
 * In the panel's memory only: when the panel restarts, a stop goes on by
 * itself, but a restart's second half is lost. Its entry stays "asked for".
 */

/** After an answer of CloudNet's. */
export const STOP_POLL_MS = 1000;
/** How long an end is waited for. Then nobody knows, and the user may try again. */
export const STOP_WAIT_MS = 10 * 60_000;
/** A stop that ended is shown until the state was read anew, and not longer than this. */
const STOP_KEEP_MS = 30_000;

type End = "stopped" | "runs again" | "gone";

interface StopOrder {
  networkId: string;
  name: string;
  /** The node that is asked, and the run of the service that is to end. */
  nodeId: string;
  uniqueId: string;
  /** When this run came up; another moment later says that it has ended, and runs again. */
  startedAt: number | null;
  /** It is to be started again. */
  restart: boolean;
  /** CloudNet was told to end it by force. */
  forced: boolean;
}

interface Stop extends StopOrder {
  until: number;
  endedAt: number | null;
  /** The entries in the network's log that wait for the end. */
  entries: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
}

declare global {
  var aetheraServiceStops: Map<string, Stop> | undefined;
}

function stops(): Map<string, Stop> {
  return (globalThis.aetheraServiceStops ??= new Map());
}

const keyOf = (networkId: string, name: string) => `${networkId}/${name}`;

/** Whether this run of a service was told to stop and has not ended yet. */
export function isStopping(networkId: string, service: Pick<NetworkServiceState, "name" | "uniqueId">): boolean {
  const stop = stops().get(keyOf(networkId, service.name));
  return stop !== undefined && stop.endedAt === null && stop.uniqueId === service.uniqueId;
}

/** The stop of this run of a service, as long as the state (read at `readAt`) cannot show its end yet. */
export function stoppingOf(
  networkId: string,
  service: Pick<NetworkServiceState, "name" | "uniqueId">,
  readAt: number | null,
): ServiceView["stopping"] {
  const stop = stops().get(keyOf(networkId, service.name));
  if (!stop || stop.uniqueId !== service.uniqueId) return null;
  if (stop.endedAt !== null && readAt !== null && readAt > stop.endedAt) return null;
  return { restart: stop.restart, forced: stop.forced };
}

/** A stop that was begun, for the one who tells CloudNet. */
export interface BegunStop {
  /** CloudNet did not take the order: as if it had not been given. */
  takeBack: () => void;
  /** CloudNet says that it has ended. */
  ended: () => Promise<void>;
}

/**
 * Keeps in mind that a service is told to stop, and waits for its end. One
 * more for the same run (by force) joins the first. `entry` is the one in the
 * network's log that is marked when the end is known.
 */
export function beginStop(order: StopOrder, entry: string): BegunStop {
  const key = keyOf(order.networkId, order.name);
  const before = stops().get(key);
  if (before && before.endedAt === null && before.uniqueId === order.uniqueId) {
    const { forced } = before;
    before.forced ||= order.forced;
    before.entries.add(entry);
    return {
      takeBack: () => {
        before.entries.delete(entry);
        before.forced = forced;
      },
      ended: () => finish(key, before, "stopped"),
    };
  }
  if (before?.timer) clearTimeout(before.timer);
  const stop: Stop = { ...order, until: Date.now() + STOP_WAIT_MS, endedAt: null, entries: new Set([entry]), timer: null };
  stops().set(key, stop);
  lookLater(key, stop);
  return { takeBack: () => drop(key, stop), ended: () => finish(key, stop, "stopped") };
}

const current = (key: string, stop: Stop) => stops().get(key) === stop && stop.endedAt === null;

function drop(key: string, stop: Stop): void {
  if (stop.timer) clearTimeout(stop.timer);
  if (stops().get(key) === stop) stops().delete(key);
}

function lookLater(key: string, stop: Stop): void {
  if (stop.timer) clearTimeout(stop.timer);
  stop.timer = setTimeout(() => void look(key, stop), STOP_POLL_MS);
  stop.timer.unref?.();
}

/** Whether this run has ended; null when it has not, or CloudNet does not say (it answers nothing while it ends one by force). */
async function endOf(stop: Stop): Promise<End | null> {
  try {
    const now = await serviceNow(stop.nodeId, stop.uniqueId);
    if (now.phase === "stopped") return "stopped";
    // While the process ends its wrapper has gone already, so there is no moment: not the end yet.
    return stop.startedAt !== null && now.startedAt !== null && now.startedAt !== stop.startedAt ? "runs again" : null;
  } catch (err) {
    return (err as { code?: unknown }).code === "SERVICE_GONE" ? "gone" : null;
  }
}

async function look(key: string, stop: Stop): Promise<void> {
  const end = await endOf(stop);
  if (!current(key, stop)) return;
  if (end) return finish(key, stop, end);
  if (Date.now() < stop.until) return lookLater(key, stop);
  drop(key, stop);
  await markAll(stop, "unknown");
}

async function finish(key: string, stop: Stop, end: End): Promise<void> {
  if (!current(key, stop)) return;
  if (end === "stopped" && stop.restart) {
    try {
      await setLifecycle(stop.nodeId, stop.uniqueId, "start");
    } catch (err) {
      if ((err as { code?: unknown }).code === "SERVICE_GONE") end = "gone";
      else {
        // It is looked at again, and started then.
        if (current(key, stop) && Date.now() < stop.until) return lookLater(key, stop);
        console.warn(`[networks] ${stop.name} was stopped for a restart and could not be started again:`, err);
        end = "gone";
      }
    }
    if (!current(key, stop)) return;
  }
  stop.endedAt = Date.now();
  if (stop.timer) clearTimeout(stop.timer);
  stop.timer = setTimeout(() => drop(key, stop), STOP_KEEP_MS);
  stop.timer.unref?.();
  // A restart of one that is gone did not bring it back.
  await markAll(stop, end === "gone" && stop.restart ? "unknown" : undefined);
}

async function markAll(stop: Stop, result: "unknown" | undefined): Promise<void> {
  for (const entry of stop.entries) await markEntry(entry, { result });
}

/** For tests: no stop is under way. */
export function forgetServiceStops(): void {
  for (const stop of stops().values()) if (stop.timer) clearTimeout(stop.timer);
  stops().clear();
}
