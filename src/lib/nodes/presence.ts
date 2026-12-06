import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { NODE_OFFLINE_AFTER_MS } from "@/host/protocol/messages";
import { sendOrder } from "./outbox";
import type { NodeCapacity } from "@/lib/db/models/node";

/**
 * Whether a runner is there: every request it makes with a session counts
 * (design: liveness from the runner's requests, not from the stream).
 * Written to the node record at most every 15 s.
 *
 * While a node is there the panel asks it for its version and capacity
 * when it connects and every minute.
 */

const WRITE_EVERY_MS = 15_000;
const ASK_EVERY_MS = 60_000;

interface State {
  seen: Map<string, number>;
  written: Map<string, number>;
  pollers: Map<string, ReturnType<typeof setInterval>>;
}

declare global {
  var aetheraRunnerPresence: State | undefined;
}

function state(): State {
  return (globalThis.aetheraRunnerPresence ??= { seen: new Map(), written: new Map(), pollers: new Map() });
}

export function touch(nodeId: string): void {
  const s = state();
  const now = Date.now();
  s.seen.set(nodeId, now);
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
  if (s.pollers.has(nodeId)) return;
  const run = () =>
    void ask(nodeId).catch((err) => console.warn("[nodes] Could not ask a node for its capacity:", err));
  const timer = setInterval(() => {
    if (!isOnline(nodeId)) {
      forget(nodeId);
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
  for (const nodeId of [...state().pollers.keys()]) forget(nodeId);
  state().seen.clear();
  state().written.clear();
}
