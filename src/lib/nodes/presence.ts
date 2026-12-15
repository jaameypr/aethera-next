import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { NODE_OFFLINE_AFTER_MS } from "@/host/protocol/messages";
import { failOrders, OrderError, reachable, sendOrder } from "./outbox";
import { endStreamsOf } from "./streams";
import { forgetRunner, noteRunner, runnerFactsOf, servedNode } from "./runner-support";
import type { NodeCapacity } from "@/lib/db/models/node";
import { PROTOCOL_UNNAMED, type NodeRole, type RunnerVersion } from "@/host/protocol/messages";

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
 * registered with onNodeConnected for the node's role is called (servers
 * work for servers nodes only, unless a hook says otherwise). A node that
 * goes offline fails the orders waiting for it and ends its streams at once.
 *
 * A node whose runner the panel does not serve (too old or too new, see
 * runner-support.ts) is connected but not online: nothing is given to it but
 * questions of its version and capacity and the update, and nothing is
 * compared when it connects.
 */

const WRITE_EVERY_MS = 15_000;
const ASK_EVERY_MS = 60_000;
const OFFLINE_CHECK_MS = 5_000;

type ConnectedHook = (nodeId: string) => void | Promise<void>;
/** A hook and the roles of the nodes it is called for. */
interface Registered {
  hook: ConnectedHook;
  roles: readonly NodeRole[];
}
/** What a runner said of itself, and what it had answered the panel before. */
type VersionHook = (
  nodeId: string,
  said: RunnerVersion,
  before: { runnerVersion?: string; runnerImage?: string } | null,
) => void | Promise<void>;

interface State {
  seen: Map<string, number>;
  written: Map<string, number>;
  pollers: Map<string, ReturnType<typeof setInterval>>;
  /** Nodes with a new session that has not called yet. */
  fresh: Set<string>;
  connectHooks: Set<Registered>;
  versionHooks: Set<VersionHook>;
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
    connectHooks: new Set(),
    versionHooks: new Set(),
    watchdog: null,
  });
  // A state from before this module had these (a dev reload).
  s.fresh ??= new Set();
  s.connectHooks ??= new Set();
  s.versionHooks ??= new Set();
  s.watchdog ??= null;
  return s;
}

/**
 * `hook` is called for every node of `roles` (servers nodes unless it says
 * otherwise) whose runner connected anew.
 */
export function onNodeConnected(
  hook: ConnectedHook,
  options: { roles?: readonly NodeRole[] } = {},
): () => void {
  const entry: Registered = { hook, roles: [...(options.roles ?? ["servers"])] };
  state().connectHooks.add(entry);
  return () => state().connectHooks.delete(entry);
}

/** `hook` is called with what a node's runner says of itself, each time it is asked. */
export function onRunnerVersion(hook: VersionHook): () => void {
  state().versionHooks.add(hook);
  return () => state().versionHooks.delete(hook);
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
    if (!isConnected(nodeId, undefined, now)) wentOffline(nodeId);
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

/** Whether its runner called within the last minute, whatever it runs. */
export function isConnected(nodeId: string, recorded?: Date | null, now = Date.now()): boolean {
  const seen = lastSeen(nodeId, recorded);
  return seen !== null && now - seen < NODE_OFFLINE_AFTER_MS;
}

/** Whether the panel can give the node work now: connected, with a runner it serves. */
export function isOnline(nodeId: string, recorded?: Date | null, now = Date.now()): boolean {
  return isConnected(nodeId, recorded, now) && servedNode(nodeId);
}

/**
 * What a runner's answer to `node.hardening` makes of the node's record:
 * whether it hardens; unset when its runner does not know the order (one from
 * before it). Nothing for any other failure: what it said last stays.
 */
function hardeningChange(
  answer: PromiseSettledResult<unknown>,
): { set?: { serverHardening: boolean }; unset?: true } {
  if (answer.status === "fulfilled") {
    const on = (answer.value as { on?: unknown } | null)?.on;
    return typeof on === "boolean" ? { set: { serverHardening: on } } : {};
  }
  return answer.reason instanceof OrderError && answer.reason.code === "UNKNOWN_ORDER" ? { unset: true } : {};
}

/**
 * Asks the node whether it hardens its servers' containers, and keeps the
 * answer on its record (hostHardens reads it). Before its kept containers are
 * checked (compareNode): one made without hardening goes on a node that hardens.
 */
export async function askHardening(nodeId: string): Promise<void> {
  const [answer] = await Promise.allSettled([sendOrder(nodeId, "node.hardening", {})]);
  const change = hardeningChange(answer);
  if (!change.set && !change.unset) return;
  await connectDB();
  await NodeModel.updateOne(
    { _id: nodeId, state: "active" },
    change.set ? { $set: change.set } : { $unset: { serverHardening: 1 } },
  );
}

async function ask(nodeId: string, role: NodeRole): Promise<void> {
  const [version, capacity, hardening] = await Promise.allSettled([
    sendOrder(nodeId, "node.version", {}),
    sendOrder(nodeId, "node.capacity", {}),
    // A servers order: a CloudNet runner makes no servers' containers and refuses it (WRONG_ROLE).
    role === "servers" ? sendOrder(nodeId, "node.hardening", {}) : Promise.resolve(null),
  ]);
  const set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  const hardens = hardeningChange(hardening);
  if (hardens.set) Object.assign(set, hardens.set);
  if (hardens.unset) $unset.serverHardening = 1;
  let said: RunnerVersion | null = null;
  if (version.status === "fulfilled") {
    said = version.value as RunnerVersion;
    const protocol = said.protocol ?? PROTOCOL_UNNAMED;
    set.runnerVersion = said.version;
    set.askedVersion = said.version;
    set.runnerProtocol = protocol;
    if (said.image) set.runnerImage = said.image;
    else $unset.runnerImage = 1;
    // The CloudNet version a CloudNet runner says (the one its install pinned).
    if (said.cloudnetVersion) set.cloudnetVersion = said.cloudnetVersion;
    // A version it answers outranks what it said at its session (the same, but with its image).
    if (runnerFactsOf(nodeId)?.version === said.version) noteRunner(nodeId, { ...said, protocol });
  }
  if (capacity.status === "fulfilled") {
    set.capacity = capacity.value as NodeCapacity;
    set.capacityAt = new Date();
  }
  if (Object.keys(set).length === 0 && Object.keys($unset).length === 0) return;
  await connectDB();
  const before = await NodeModel.findOneAndUpdate(
    { _id: nodeId, state: "active" },
    { $set: set, ...(Object.keys($unset).length ? { $unset } : {}) },
  )
    .select("askedVersion runnerVersion runnerImage")
    .lean<{ askedVersion?: string; runnerVersion?: string; runnerImage?: string }>();
  if (!said || !before) return;
  // Its session wrote runnerVersion already: what it answered before is what ran before.
  const was = { runnerVersion: before.askedVersion ?? before.runnerVersion, runnerImage: before.runnerImage };
  for (const hook of [...state().versionHooks]) {
    void Promise.resolve()
      .then(() => hook(nodeId, said, was))
      .catch((err) => console.warn("[nodes] Noting a runner's version failed:", err));
  }
}

/**
 * A runner connected: ask it now, and every minute while it stays. `role` is
 * the node's, as its record says (the runner routes read it with the session).
 */
export function connected(nodeId: string, role: NodeRole = "servers"): void {
  const s = state();
  if (s.fresh.delete(nodeId)) {
    // Its streams ended with its last connection.
    endStreamsOf(nodeId, "The node connected again");
    // A runner the panel does not serve is not compared: nothing is asked of
    // it until it is updated (a new runner opens a new session). Only the
    // hooks for the node's role are called.
    const forRole = [...s.connectHooks].filter((entry) => entry.roles.includes(role)).map((entry) => entry.hook);
    const hooks = servedNode(nodeId) ? forRole : [];
    if (!hooks.length && forRole.length) {
      console.warn(`[nodes] Node ${nodeId} connected with a runner this panel does not serve: it is not given work until it is updated.`);
    }
    for (const hook of hooks) {
      void Promise.resolve()
        .then(() => hook(nodeId))
        .catch((err) => console.warn("[nodes] Comparing a node that connected failed:", err));
    }
  }
  watch();
  if (s.pollers.has(nodeId)) return;
  const run = () =>
    void ask(nodeId, role).catch((err) => console.warn("[nodes] Could not ask a node for its capacity:", err));
  const timer = setInterval(() => {
    if (!isConnected(nodeId)) {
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

/** A node that is gone for good (revoked, removed): what its runner said goes too. */
export function forgetNode(nodeId: string): void {
  forget(nodeId);
  forgetRunner(nodeId);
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
