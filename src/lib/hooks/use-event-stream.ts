"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { openEventStream, type EventStreamHandle } from "@/lib/streams/event-stream";

interface UseEventStreamOptions {
  /** Named events to listen for, besides the default "message". */
  events?: string[];
  onEvent: (event: string, data: unknown) => void;
  /** The connection was lost, ended, or could not be made. */
  onDown?: () => void;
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
  { events, onEvent, onDown, reconnect = true }: UseEventStreamOptions,
): { connected: boolean; restart: () => void } {
  const [connected, setConnected] = useState(false);
  const handle = useRef<EventStreamHandle | null>(null);

  // The latest handlers, without restarting the stream when they change.
  const onEventRef = useRef(onEvent);
  const onDownRef = useRef(onDown);
  useEffect(() => {
    onEventRef.current = onEvent;
    onDownRef.current = onDown;
  });

  const eventList = (events ?? []).join(",");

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
  }, [url, eventList, reconnect]);

  const restart = useCallback(() => handle.current?.reconnect(), []);

  return { connected, restart };
}
