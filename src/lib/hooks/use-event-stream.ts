"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { openEventStream, type EventStreamHandle, type StreamRefusal } from "@/lib/streams/event-stream";

interface UseEventStreamOptions {
  /** Named events to listen for, besides the default "message". */
  events?: string[];
  onEvent: (event: string, data: unknown) => void;
  /** The connection was lost, ended, or could not be made. */
  onDown?: () => void;
  /**
   * The server refused the stream with a 4xx: it is not tried again until
   * restart(), or a new url. Without this it is tried again, as after every
   * other failure.
   */
  onRefused?: (refusal: StreamRefusal) => void;
  /**
   * Keep reconnecting when the stream ends. Turn it off for something that
   * is not expected to produce more (the log of a stopped server): the stream
   * is then read once. Changing it restarts the stream. Default true.
   */
  reconnect?: boolean;
}

/**
 * Subscribes to a server-sent event stream for as long as `url` is set, and
 * reconnects when it drops (see openEventStream).
 */
export function useEventStream(
  url: string | null,
  { events, onEvent, onDown, onRefused, reconnect = true }: UseEventStreamOptions,
): { connected: boolean; restart: () => void } {
  const [connected, setConnected] = useState(false);
  const handle = useRef<EventStreamHandle | null>(null);

  // The latest handlers, without restarting the stream when they change.
  const onEventRef = useRef(onEvent);
  const onDownRef = useRef(onDown);
  const onRefusedRef = useRef(onRefused);
  useEffect(() => {
    onEventRef.current = onEvent;
    onDownRef.current = onDown;
    onRefusedRef.current = onRefused;
  });

  const eventList = (events ?? []).join(",");
  const asksWhy = onRefused !== undefined;

  useEffect(() => {
    if (!url) return;

    const stream = openEventStream({
      url,
      events: eventList ? eventList.split(",") : [],
      onEvent: (event, data) => onEventRef.current(event, data),
      onOpen: () => setConnected(true),
      onDown: () => {
        setConnected(false);
        onDownRef.current?.();
      },
      onRefused: asksWhy ? (refusal) => onRefusedRef.current?.(refusal) : undefined,
      shouldReconnect: () => reconnect,
    });
    handle.current = stream;

    // Back from a sleeping laptop or a dropped network: do not sit out the
    // rest of a backoff delay.
    const wake = () => {
      if (document.visibilityState === "visible") stream.wake();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);

    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      stream.close();
      handle.current = null;
      setConnected(false);
    };
  }, [url, eventList, asksWhy, reconnect]);

  const restart = useCallback(() => handle.current?.reconnect(), []);

  return { connected, restart };
}
