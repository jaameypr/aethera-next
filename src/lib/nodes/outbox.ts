import "server-only";

import {
  isNodeId,
  isOrderType,
  ORDER_RESULTS,
  ORDER_TIMEOUT_MS,
  ordersFor,
  signOrder,
  type Answer,
  type NodeRole,
  type Order,
  type OrderEnvelope,
  type OrderType,
} from "@/host/protocol/messages";
import type { HostErrorDetail } from "@/host/errors";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { getPanelIdentity, reserveOrderIds } from "./identity";
import { notServedMessage } from "./runner-support";

/**
 * The orders a runner the panel does not serve (too old or too new,
 * runner-support.ts) is still given: what it is, and its update. Nothing
 * else: it may not understand an order, or answer it as the panel expects.
 */
const FOR_UNSERVED = new Set<OrderType>(["node.version", "node.capacity", "node.update", "cloudnet.update"]);

/**
 * Orders waiting for a node, in the panel's memory.
 *
 * An order stays here until the runner answers it, its time runs out or the
 * node is revoked. Every connection of the runner (event stream or long poll)
 * is handed every unanswered order, signed for the session of that
 * connection; a runner that sees an order twice does not carry it out twice,
 * and the second answer finds nothing here. Order ids come from a counter
 * kept with the panel's key, so they grow across panel restarts and a runner
 * never takes a new order for one it has already taken.
 */

export interface OutgoingOrder {
  id: number;
  /** The order, signed for the session it is handed to. */
  sealFor(session: string): OrderEnvelope;
}

interface Pending extends OutgoingOrder {
  type: OrderType;
  resolve(result: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface Box {
  pending: Map<number, Pending>;
  listeners: Set<(order: OutgoingOrder) => void>;
  onDrop: Set<() => void>;
  /** How to close the node's one order stream and its one long poll. */
  open: Partial<Record<ConnectionKind, () => void>>;
}

export type ConnectionKind = "stream" | "poll";

interface State {
  boxes: Map<string, Box>;
  /** The block of order ids this process holds, and the one it is asking for. */
  ids: { next: number; to: number } | null;
  reserving: Promise<void> | null;
  /** Per node, the order being given: orders reach a node one after another, in the order of their ids. */
  giving: Map<string, Promise<void>>;
  /** Nodes revoked since the panel started: no order is given to them. */
  revoked: Set<string>;
  /** Nodes that went offline and have not called since: an order fails at once. */
  offline: Set<string>;
}

declare global {
  var aetheraRunnerOutbox: State | undefined;
}

function state(): State {
  return (globalThis.aetheraRunnerOutbox ??= {
    boxes: new Map(),
    ids: null,
    reserving: null,
    giving: new Map(),
    revoked: new Set(),
    offline: new Set(),
  });
}

function box(nodeId: string): Box {
  const { boxes } = state();
  let b = boxes.get(nodeId);
  if (!b) {
    b = { pending: new Map(), listeners: new Set(), onDrop: new Set(), open: {} };
    boxes.set(nodeId, b);
  }
  return b;
}

/** At most this many orders wait for one node. */
const MAX_PENDING = 256;

export class OrderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** For a failure the runner reported: its own message, as it gave it. */
    readonly detail?: string,
    /** For one it refused: what the refusal names besides, from a runner that knows it. */
    readonly refusal: HostErrorDetail = {},
  ) {
    super(message);
    this.name = "OrderError";
  }
}

/** How many order ids a panel process takes from the counter at a time. */
const ID_BLOCK = 1000;

async function nextOrderId(): Promise<number> {
  const s = state();
  for (;;) {
    const ids = s.ids;
    if (ids && ids.next <= ids.to) return ids.next++;
    s.reserving ??= reserveOrderIds(ID_BLOCK)
      .then((block) => {
        s.ids = { next: block.from, to: block.to };
      })
      .finally(() => {
        s.reserving = null;
      });
    await s.reserving;
  }
}

/** The role of an active node (one from before roles is a servers node); null for any other node. */
async function activeRole(nodeId: string): Promise<NodeRole | null> {
  await connectDB();
  const node = await NodeModel.findOne({ _id: nodeId, state: "active" }).select("role").lean<{ role?: NodeRole }>();
  return node ? (node.role ?? "servers") : null;
}

/**
 * Gives a node an order from the fixed list and waits for its answer, which
 * comes back checked. Throws at once for an order that is not on the list;
 * fails with NOT_ACTIVE for a node that is not active (pending, revoked or
 * gone), and with WRONG_ROLE for an order its role does not take (a servers
 * order to a CloudNet node, or the other way round): such an order is never
 * signed nor queued. A node's orders are given one after another, so they
 * reach it in the order of their ids.
 */
export function sendOrder(
  nodeId: string,
  type: OrderType,
  args: Record<string, unknown>,
  timeoutMs = ORDER_TIMEOUT_MS,
): Promise<unknown> {
  if (!isOrderType(type)) throw new OrderError(`Not an order a node takes: ${String(type)}`, "UNKNOWN_ORDER");
  if (!isNodeId(nodeId)) throw new OrderError("Not a node id", "INVALID_NODE");
  const s = state();

  return new Promise<unknown>((resolve, reject) => {
    const give = async () => {
      const panel = await getPanelIdentity();
      const id = await nextOrderId();
      const role = await activeRole(nodeId);
      // Checked last, with nothing awaited after it: a revoke that came in
      // between has marked the node by now.
      if (!role || s.revoked.has(nodeId)) throw new OrderError("The node is not active", "NOT_ACTIVE");
      if (!ordersFor(role).has(type)) {
        throw new OrderError(`This is a ${role} node: it does not take ${type}`, "WRONG_ROLE");
      }
      if (s.offline?.has(nodeId)) throw new OrderError("The node cannot be reached", "UNREACHABLE");
      const notServed = FOR_UNSERVED.has(type) ? null : notServedMessage(nodeId);
      if (notServed) throw new OrderError(notServed, "UNREACHABLE");
      const b = box(nodeId);
      if (b.pending.size >= MAX_PENDING) throw new OrderError("Too many orders wait for this node", "BUSY");
      const order: Omit<Order, "session"> = {
        id,
        type,
        args,
        nodeId,
        generation: panel.generation,
        issuedAt: Date.now(),
        // A runner that knows it says what a refusal names besides its code.
        detail: true,
      };
      const sealFor = (session: string) => signOrder(panel.privateKey, { ...order, session });
      const timer = setTimeout(() => {
        b.pending.delete(id);
        reject(new OrderError("The node did not answer in time", "TIMEOUT"));
      }, timeoutMs);
      timer.unref?.();
      b.pending.set(id, { id, sealFor, type, resolve, reject, timer });
      for (const listener of [...b.listeners]) listener({ id, sealFor });
    };
    const before = s.giving.get(nodeId) ?? Promise.resolve();
    const turn = before.then(give).catch(reject);
    s.giving.set(nodeId, turn);
    void turn.finally(() => {
      if (s.giving.get(nodeId) === turn) s.giving.delete(nodeId);
    });
  });
}

/** Every unanswered order of a node with an id above `after`, oldest first. */
export function pendingOrders(nodeId: string, after = 0): OutgoingOrder[] {
  const b = state().boxes.get(nodeId);
  if (!b) return [];
  return [...b.pending.values()]
    .filter((p) => p.id > after)
    .sort((x, y) => x.id - y.id)
    .map(({ id, sealFor }) => ({ id, sealFor }));
}

/** Calls `listener` for every order given to the node from now on. */
export function subscribe(nodeId: string, listener: (order: OutgoingOrder) => void): () => void {
  const b = box(nodeId);
  b.listeners.add(listener);
  return () => b.listeners.delete(listener);
}

/**
 * A node has one order stream and one long poll at a time: a new one closes
 * the one before with `close`. Returns what to call when this one ends.
 */
export function claimConnection(nodeId: string, kind: ConnectionKind, close: () => void): () => void {
  const b = box(nodeId);
  const before = b.open[kind];
  b.open[kind] = close;
  if (before) {
    try {
      before();
    } catch (err) {
      console.warn("[nodes] Closing a connection failed:", err);
    }
  }
  return () => {
    if (b.open[kind] === close) delete b.open[kind];
  };
}

/** Calls `cleanup` when the node is dropped (revoked). */
export function onDrop(nodeId: string, cleanup: () => void): () => void {
  const b = box(nodeId);
  b.onDrop.add(cleanup);
  return () => b.onDrop.delete(cleanup);
}

/**
 * Orders above `after`, as soon as there is one, or none after `holdMs`
 * (long polling) or when `signal` ends the wait.
 */
export async function waitForOrders(
  nodeId: string,
  after: number,
  holdMs: number,
  signal?: AbortSignal,
): Promise<OutgoingOrder[]> {
  const now = pendingOrders(nodeId, after);
  if (now.length || signal?.aborted) return now;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stop();
      stopDrop();
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, holdMs);
    const stop = subscribe(nodeId, (order) => {
      if (order.id > after) done();
    });
    const stopDrop = onDrop(nodeId, done);
    signal?.addEventListener("abort", done);
  });
  return pendingOrders(nodeId, after);
}

export type AnswerOutcome = "taken" | "unknown" | "malformed";

/**
 * Takes a runner's answer to one of its own node's orders. An answer to an
 * order this node was not given is "unknown"; a result that does not fit the
 * order is "malformed", and the order fails.
 */
/** The type of an order waiting for this node's answer; undefined for any other id. */
export function waitingOrderType(nodeId: string, orderId: number): OrderType | undefined {
  return state().boxes.get(nodeId)?.pending.get(orderId)?.type;
}

export function answerOrder(nodeId: string, answer: Answer): AnswerOutcome {
  const b = state().boxes.get(nodeId);
  const pending = b?.pending.get(answer.orderId);
  if (!b || !pending) return "unknown";
  b.pending.delete(answer.orderId);
  clearTimeout(pending.timer);

  if (!answer.ok) {
    const { code, message, ...refusal } = answer.error!;
    pending.reject(new OrderError(`The node could not carry out the order: ${message}`, code, message, refusal));
    return "taken";
  }
  try {
    pending.resolve(ORDER_RESULTS[pending.type](answer.result));
    return "taken";
  } catch (err) {
    pending.reject(
      new OrderError(
        `The node's answer to the order is not well-formed: ${err instanceof Error ? err.message : "?"}`,
        "MALFORMED_ANSWER",
      ),
    );
    return "malformed";
  }
}

/**
 * Fails every order of a node and closes its connections. With `revoked`, no
 * order is given to it again.
 */
export function dropNode(nodeId: string, reason: string, revoked = false): void {
  const { boxes } = state();
  if (revoked) state().revoked.add(nodeId);
  const b = boxes.get(nodeId);
  if (!b) return;
  boxes.delete(nodeId);
  for (const pending of b.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(new OrderError(reason, "DROPPED"));
  }
  for (const cleanup of [...b.onDrop]) {
    try {
      cleanup();
    } catch (err) {
      console.warn("[nodes] Closing a connection failed:", err);
    }
  }
}

/**
 * Fails every order waiting for a node that cannot be reached (it went
 * offline), at once instead of when each one's time runs out. Its
 * connections stay: the runner may be back in a moment.
 */
export function failOrders(nodeId: string, reason: string): void {
  (state().offline ??= new Set()).add(nodeId);
  const b = state().boxes.get(nodeId);
  if (!b) return;
  for (const pending of [...b.pending.values()]) {
    b.pending.delete(pending.id);
    clearTimeout(pending.timer);
    pending.reject(new OrderError(reason, "UNREACHABLE"));
  }
}

/** The node called again: orders wait for it again. */
export function reachable(nodeId: string): void {
  state().offline?.delete(nodeId);
}

/** How many orders wait for a node. */
export function pendingCount(nodeId: string): number {
  return state().boxes.get(nodeId)?.pending.size ?? 0;
}

/** Everything the panel held in memory, as after a restart. */
export function dropAll(): void {
  for (const nodeId of [...state().boxes.keys()]) dropNode(nodeId, "The panel let go of the node");
  state().revoked.clear();
  state().offline?.clear();
  state().ids = null;
}
