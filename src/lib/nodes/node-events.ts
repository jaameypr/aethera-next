import "server-only";

import type { HostContainerEvent } from "@/host/types";

/**
 * The container events runners report (POST /api/runner/events), handed to
 * whoever listens: the panel's event listener, which applies the same rules
 * as for the local host, to the servers of that node only.
 *
 * Each node has a budget of events per minute. What comes past it is dropped
 * and counted; the next time the node reports, in a new minute, the node is
 * compared instead, which settles whatever the dropped events would have
 * changed. A node that floods the panel costs it at most its budget.
 */

/** Events of one node handled per minute; a node of many servers restarting together stays well below. */
export const NODE_EVENTS_PER_MINUTE = 2_000;
const WINDOW_MS = 60_000;

type Listener = (nodeId: string, event: HostContainerEvent) => void;
type CompareListener = (nodeId: string) => void;

interface Budget {
  windowStart: number;
  used: number;
  dropped: number;
}

interface NodeEventsState {
  listeners: Set<Listener>;
  compare: Set<CompareListener>;
  budgets: Map<string, Budget>;
}

declare global {
  var aetheraNodeEvents: NodeEventsState | undefined;
}

function state(): NodeEventsState {
  return (globalThis.aetheraNodeEvents ??= { listeners: new Set(), compare: new Set(), budgets: new Map() });
}

export function onNodeEvent(listener: Listener): () => void {
  state().listeners.add(listener);
  return () => state().listeners.delete(listener);
}

/** Called for a node whose events were dropped past its budget, once it reports again. */
export function onNodeNeedsCompare(listener: CompareListener): () => void {
  state().compare.add(listener);
  return () => state().compare.delete(listener);
}

export function deliverNodeEvents(nodeId: string, events: HostContainerEvent[], now = Date.now()): void {
  const { budgets, listeners, compare } = state();
  let budget = budgets.get(nodeId);
  let settle = false;
  if (!budget || now - budget.windowStart >= WINDOW_MS || now < budget.windowStart) {
    settle = (budget?.dropped ?? 0) > 0;
    budget = { windowStart: now, used: 0, dropped: 0 };
    budgets.set(nodeId, budget);
  }

  const take = Math.max(0, Math.min(events.length, NODE_EVENTS_PER_MINUTE - budget.used));
  budget.used += take;
  if (take < events.length) {
    if (budget.dropped === 0) {
      console.warn(`[nodes] Node ${nodeId} reports more than ${NODE_EVENTS_PER_MINUTE} events a minute; the rest is dropped`);
    }
    budget.dropped += events.length - take;
  }

  for (const event of events.slice(0, take)) {
    for (const listener of [...listeners]) {
      try {
        listener(nodeId, event);
      } catch (err) {
        console.warn("[nodes] Handing on a node's event failed:", err);
      }
    }
  }

  if (settle) {
    for (const listener of [...compare]) {
      try {
        listener(nodeId);
      } catch (err) {
        console.warn("[nodes] Asking for a node's comparison failed:", err);
      }
    }
  }
}

/** For tests and the log: this minute's count of a node's events. */
export function nodeEventBudget(nodeId: string): { used: number; dropped: number } | null {
  const b = state().budgets.get(nodeId);
  return b ? { used: b.used, dropped: b.dropped } : null;
}

export function forgetNodeEventBudgets(nodeId?: string): void {
  if (nodeId === undefined) state().budgets.clear();
  else state().budgets.delete(nodeId);
}
