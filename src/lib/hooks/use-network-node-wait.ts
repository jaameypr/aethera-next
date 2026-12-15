"use client";

import { useEffect, useState } from "react";

export type NodeWait = "pending" | "enrolled" | "online" | "revoked" | "gone" | "lost";

/** How often the network's nodes are asked for while a node is awaited. */
export const NODE_WAIT_MS = 2000;

interface Row {
  id: string;
  state: "pending" | "active" | "revoked" | "removed";
  online: boolean;
}

/** Where a node is on its way, from its row in the network's node list (no row: gone). */
export function waitOf(row: Row | undefined): NodeWait {
  if (!row || row.state === "removed") return "gone";
  if (row.state === "pending") return "pending";
  if (row.state === "revoked") return "revoked";
  return row.online ? "online" : "enrolled";
}

/**
 * Waits for a node of a network to come online: asks `GET /api/networks/<key>/nodes`
 * every 2 s, and stops at `online`, `revoked`, `gone` or `lost`, and when
 * the component goes. A failed ask is asked again; a network that is not
 * there (404) means the node is gone for this user, and a 401 or 403 that the
 * user has lost the access (`lost`).
 */
export function useNetworkNodeWait(networkKey: string, nodeId: string | null): NodeWait {
  const [state, setState] = useState<NodeWait>("pending");

  useEffect(() => {
    setState("pending");
    if (!nodeId) return;
    let stopped = false;
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const res = await fetch(`/api/networks/${networkKey}/nodes`, { cache: "no-store" });
        if (stopped) return;
        if (res.status === 404) {
          setState("gone");
          clearInterval(timer);
          return;
        }
        // Not signed in or not allowed any more: asking again will not change that.
        if (res.status === 401 || res.status === 403) {
          setState("lost");
          clearInterval(timer);
          return;
        }
        if (!res.ok) return;
        const body = (await res.json()) as { nodes?: Row[] };
        if (stopped) return;
        const next = waitOf(body.nodes?.find((n) => n.id === nodeId));
        setState(next);
        if (next === "online" || next === "revoked" || next === "gone") clearInterval(timer);
      } catch {
        // asked again shortly
      } finally {
        busy = false;
      }
    }, NODE_WAIT_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [networkKey, nodeId]);

  return state;
}
