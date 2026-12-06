import "server-only";

import type { HostContainerEvent } from "@/host/types";

/**
 * The container events runners report (POST /api/runner/events), handed to
 * whoever listens: the panel's event listener, which applies the same rules
 * as for the local host, to the servers of that node only.
 */

type Listener = (nodeId: string, event: HostContainerEvent) => void;

declare global {
  var aetheraNodeEventListeners: Set<Listener> | undefined;
}

function listeners(): Set<Listener> {
  return (globalThis.aetheraNodeEventListeners ??= new Set());
}

export function onNodeEvent(listener: Listener): () => void {
  listeners().add(listener);
  return () => listeners().delete(listener);
}

export function deliverNodeEvents(nodeId: string, events: HostContainerEvent[]): void {
  for (const event of events) {
    for (const listener of [...listeners()]) {
      try {
        listener(nodeId, event);
      } catch (err) {
        console.warn("[nodes] Handing on a node's event failed:", err);
      }
    }
  }
}
