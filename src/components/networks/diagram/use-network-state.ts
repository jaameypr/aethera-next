"use client";

import { useEffect, useState } from "react";
import { useEventStream } from "@/lib/hooks/use-event-stream";
import type { NetworkState } from "@/lib/networks/state-types";
import { placeServices, type Places } from "./model";

/** Why the state does not come any more: the right or the login is gone, it is open in too many tabs, or the panel refused it. */
export type Ended = { why: "access" } | { why: "login" } | { why: "replaced" } | { why: "refused"; status: number };

/** A connection that is back within this time (ms) was never away, as far as the page tells. */
const BREAK_TOLD_AFTER_MS = 3_000;

/** `connected`, but a break that is over within BREAK_TOLD_AFTER_MS is none. */
function useSteady(connected: boolean): boolean {
  const [steady, setSteady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSteady(connected), connected ? 0 : BREAK_TOLD_AFTER_MS);
    return () => clearTimeout(timer);
  }, [connected]);
  return connected || steady;
}

/** Whether a message is a state: the panel checked what is in it. */
function isState(data: unknown): data is NetworkState {
  if (data === null || typeof data !== "object") return false;
  const state = data as Partial<Record<keyof NetworkState, unknown>>;
  return Array.isArray(state.nodes) && Array.isArray(state.tasks) && Array.isArray(state.services);
}

/**
 * The live state of a network (GET /api/networks/<key>/state/stream: the
 * whole of it in every message), and the place each service keeps in the
 * diagrams while the page is open.
 */
export function useNetworkState(networkKey: string) {
  const [shown, setShown] = useState<{ state: NetworkState; places: Places } | null>(null);
  const [ended, setEnded] = useState<Ended | null>(null);

  const { connected, restart } = useEventStream(
    ended === null ? `/api/networks/${encodeURIComponent(networkKey)}/state/stream` : null,
    {
      events: ["end"],
      onEvent: (event, data) => {
        if (event === "message" && isState(data)) {
          setShown((before) => ({ state: data, places: placeServices(before?.places ?? null, data) }));
        } else if (event === "end") {
          // After any other reason the stream connects again by itself.
          const reason = (data as { reason?: unknown } | null | undefined)?.reason;
          if (reason === "access" || reason === "replaced") setEnded({ why: reason });
        }
      },
      onRefused: ({ status }) =>
        setEnded(
          status === 401 ? { why: "login" } : status === 403 || status === 404 ? { why: "access" } : { why: "refused", status },
        ),
    },
  );

  const steady = useSteady(connected);

  return {
    shown,
    ended,
    connected: steady,
    /** Connects again: after the stream ended for good, or at once while it waits to. */
    again: () => (ended === null ? restart() : setEnded(null)),
  };
}
