/**
 * A server-sent event stream that comes back.
 *
 * A bare EventSource gives up for good when the server answers with an HTTP
 * error (a server that is not up yet, an expired login, a proxy hiccup), and
 * the streams here are also ended by the server on purpose (event "end") when
 * a container stops or is replaced. In both cases the view used to stay
 * frozen until the page was reloaded. This reconnects, backing off while it
 * keeps failing, for as long as `shouldReconnect` says so.
 *
 * Framework-free so it can be tested without a browser.
 */

export interface EventStreamOptions {
  url: string;
  /** Named events to listen for, besides the default "message". */
  events?: string[];
  /** Called with the event name ("message" for unnamed) and its parsed data. */
  onEvent: (event: string, data: unknown) => void;
  onOpen?: () => void;
  /** The connection was lost or ended. */
  onDown?: () => void;
  /** Asked before each reconnect. Default: always reconnect. */
  shouldReconnect?: () => boolean;
  now?: () => number;
}

export interface EventStreamHandle {
  /** Drops the current connection, if any, and connects again right away. */
  reconnect(): void;
  /** Like reconnect, but only if there is no working connection. */
  wake(): void;
  close(): void;
}

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 10_000];
/** A connection that lasted this long counts as healthy: backoff starts over. */
const STABLE_MS = 5_000;

export function openEventStream(options: EventStreamOptions): EventStreamHandle {
  const { url, events = [], onEvent, onOpen, onDown } = options;
  const shouldReconnect = options.shouldReconnect ?? (() => true);
  const now = options.now ?? (() => Date.now());

  // Captured once: a reconnect must not depend on the global still being
  // there (it is absent on the server, and tests replace it).
  const EventSourceImpl = typeof EventSource === "undefined" ? null : EventSource;

  let source: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let openedAt = 0;
  let closed = false;

  const parse = (raw: unknown): unknown => {
    if (typeof raw !== "string" || raw === "") return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  };

  function dropSource() {
    if (!source) return;
    source.close();
    source = null;
  }

  function down() {
    if (closed) return;
    const wasStable = openedAt > 0 && now() - openedAt >= STABLE_MS;
    openedAt = 0;
    dropSource();
    onDown?.();

    if (!shouldReconnect()) return;
    failures = wasStable ? 1 : failures + 1;
    const delay = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1];
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, delay);
  }

  function connect() {
    if (closed || !EventSourceImpl) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    dropSource();

    const es = new EventSourceImpl(url);
    source = es;

    es.onopen = () => {
      if (source !== es) return;
      openedAt = now();
      onOpen?.();
    };
    es.onmessage = (event) => {
      if (source !== es) return;
      const data = parse(event.data);
      if (data !== undefined) onEvent("message", data);
    };
    for (const name of events) {
      es.addEventListener(name, (event) => {
        if (source !== es) return;
        const data = parse((event as MessageEvent).data);
        if (data !== undefined) onEvent(name, data);
      });
    }
    // The server is done with this connection (container stopped/replaced).
    es.addEventListener("end", () => {
      if (source === es) down();
    });
    // Network failure or an HTTP error. The browser's own retry is not used:
    // it never retries after an HTTP error, and this way there is one path.
    es.addEventListener("error", () => {
      if (source === es) down();
    });
  }

  connect();

  return {
    reconnect() {
      if (closed) return;
      failures = 0;
      openedAt = 0;
      connect();
    },
    wake() {
      if (closed || (source && openedAt > 0)) return;
      failures = 0;
      connect();
    },
    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      dropSource();
    },
  };
}
