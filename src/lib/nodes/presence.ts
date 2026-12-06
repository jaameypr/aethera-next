import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { NODE_OFFLINE_AFTER_MS } from "@/host/protocol/messages";
import { failOrders, reachable, sendOrder } from "./outbox";
import { endStreamsOf } from "./streams";
import type { NodeCapacity } from "@/lib/db/models/node";

/**
 * Whether a runner is there: every request it makes with a session counts
 * (design: liveness from the runner's requests, not from the stream).
 * Written to the node record at most every 15 s.
 *
 * While a node is there the panel asks it for its version and capacity
 * when it connects and every minute.
 *
 * A runner that opened a new session (it started, or lost its connection)
 * is compared with the panel's records once it calls with it: whoever
 * registered with onNodeConnected is called. A node that goes offline fails
 * the orders waiting for it and ends its streams at once.
 */

const WRITE_EVERY_MS = 15_000;
const ASK_EVERY_MS = 60_000;
const OFFLINE_CHECK_MS = 5_000;

type ConnectedHook = (nodeId: string) => void | Promise<void>;

interface State {
  seen: Map<string, number>;
  written: Map<string, number>;
  pollers: Map<string, ReturnType<typeof setInterval>>;
  /** Nodes with a new session that has not called yet. */
  fresh: Set<string>;
  hooks: Set<ConnectedHook>;
  watchdog: ReturnType<typeof setInterval> | null;
}

declare global {
  var aetheraRunnerPresence: State | undefined;
}

function state(): State {
  const s = (globalThis.aetheraRunnerPresence ??= {
    seen: new Map(),
    written: new Map(),
    pollers: new Map(),
    fresh: new Set(),
    hooks: new Set(),
    watchdog: null,
  });
  // A state from before this module had these (a dev reload).
  s.fresh ??= new Set();
  s.hooks ??= new Set();
  s.watchdog ??= null;
  return s;
}

/** `hook` is called for every node whose runner connected anew. */
export function onNodeConnected(hook: ConnectedHook): () => void {
  state().hooks.add(hook);
  return () => state().hooks.delete(hook);
}

/** A runner opened a session without one: a new connection. */
export function freshSession(nodeId: string): void {
  state().fresh.add(nodeId);
}

function wentOffline(nodeId: string): void {
  failOrders(nodeId, "The node cannot be reached");
  endStreamsOf(nodeId, "The node cannot be reached");
  forget(nodeId);
}

/**
 * Every node the panel asks, or that called it, and is no longer there goes
 * offline: also one that opened a session and was gone before its stream
 * opened, whose orders would otherwise wait out their own time.
 */
export function checkOffline(now = Date.now()): void {
  const s = state();
  for (const nodeId of new Set([...s.pollers.keys(), ...s.seen.keys()])) {
    if (!isOnline(nodeId, undefined, now)) wentOffline(nodeId);
  }
}

/** Checks every few seconds whether the nodes the panel asks are still there. */
function watch(): void {
  const s = state();
  if (s.watchdog) return;
  s.watchdog = setInterval(() => checkOffline(), OFFLINE_CHECK_MS);
  s.watchdog.unref?.();
}

export function touch(nodeId: string): void {
  const s = state();
  const now = Date.now();
  s.seen.set(nodeId, now);
  watch();
  reachable(nodeId);
  if (now - (s.written.get(nodeId) ?? 0) < WRITE_EVERY_MS) return;
  s.written.set(nodeId, now);
  void (async () => {
    await connectDB();
    await NodeModel.updateOne({ _id: nodeId, state: "active" }, { $set: { lastSeenAt: new Date(now) } });
  })().catch((err) => console.warn("[nodes] Could not note that a node was seen:", err));
}

/** When the panel last heard from a node: its own memory, else the record. */
export function lastSeen(nodeId: string, recorded?: Date | null): number | null {
  return state().seen.get(nodeId) ?? recorded?.getTime() ?? null;
}

export function isOnline(nodeId: string, recorded?: Date | null, now = Date.now()): boolean {
  const seen = lastSeen(nodeId, recorded);
  return seen !== null && now - seen < NODE_OFFLINE_AFTER_MS;
}

async function ask(nodeId: string): Promise<void> {
  const [version, capacity] = await Promise.allSettled([
    sendOrder(nodeId, "node.version", {}),
    sendOrder(nodeId, "node.capacity", {}),
  ]);
  const set: Record<string, unknown> = {};
  if (version.status === "fulfilled") set.runnerVersion = (version.value as { version: string }).version;
  if (capacity.status === "fulfilled") {
    set.capacity = capacity.value as NodeCapacity;
    set.capacityAt = new Date();
  }
  if (Object.keys(set).length === 0) return;
  await connectDB();
  await NodeModel.updateOne({ _id: nodeId, state: "active" }, { $set: set });
}

/** A runner connected: ask it now, and every minute while it stays. */
export function connected(nodeId: string): void {
  const s = state();
  if (s.fresh.delete(nodeId)) {
    // Its streams ended with its last connection.
    endStreamsOf(nodeId, "The node connected again");
    for (const hook of [...s.hooks]) {
      void Promise.resolve()
        .then(() => hook(nodeId))
        .catch((err) => console.warn("[nodes] Comparing a node that connected failed:", err));
    }
  }
  watch();
  if (s.pollers.has(nodeId)) return;
  const run = () =>
    void ask(nodeId).catch((err) => console.warn("[nodes] Could not ask a node for its capacity:", err));
  const timer = setInterval(() => {
    if (!isOnline(nodeId)) {
      wentOffline(nodeId);
      return;
    }
    run();
  }, ASK_EVERY_MS);
  timer.unref?.();
  s.pollers.set(nodeId, timer);
  run();
}

/** Stops asking a node (gone offline, revoked). */
export function forget(nodeId: string): void {
  const s = state();
  const timer = s.pollers.get(nodeId);
  if (timer) clearInterval(timer);
  s.pollers.delete(nodeId);
  s.seen.delete(nodeId);
  s.written.delete(nodeId);
}

export function forgetAll(): void {
  const s = state();
  for (const nodeId of [...s.pollers.keys()]) forget(nodeId);
  s.seen.clear();
  s.written.clear();
  s.fresh.clear();
  if (s.watchdog) clearInterval(s.watchdog);
  s.watchdog = null;
}

/** For tests: whether a node is waiting to be compared. */
export function isFresh(nodeId: string): boolean {
  return state().fresh.has(nodeId);
}
