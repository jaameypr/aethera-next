import { EVENTS_BODY_MAX_BYTES, EVENTS_MAX } from "../protocol/messages";
import type { Host, HostContainerEvent, StreamHandle } from "../types";
import type { Autonomy } from "./autonomy";

/**
 * The node's container events, for the panel: watched for the runner's whole
 * life (the guard lets through only those of servers' containers), counted
 * for the crash rule, and handed to the panel a few times a second while a
 * connection is up. An event that cannot be handed over (no connection, or
 * the push failed) is not kept for later: the panel compares every server
 * of the node when the runner is back, and the runner acts on it alone.
 */

/** Events waiting for the next push, at most. */
const QUEUE_MAX = 2000;
const WATCH_RETRY_MS = 5_000;

export class EventReporter {
  private queue: HostContainerEvent[] = [];
  private connected = false;
  private watching: StreamHandle | null = null;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly options: {
      host: Host;
      autonomy: Autonomy;
      log?: (line: string) => void;
      retryMs?: number;
    },
  ) {}

  /** Starts watching; keeps trying while Docker cannot be asked. */
  async start(): Promise<void> {
    if (this.stopped || this.watching) return;
    try {
      this.watching = await this.options.host.containers.watchEvents({
        onEvent: (event) => this.take(event),
        onError: (err) => this.options.log?.(`Docker's event stream: ${err instanceof Error ? err.message : String(err)}`),
      });
    } catch (err) {
      this.options.log?.(`Docker's events cannot be watched: ${err instanceof Error ? err.message : String(err)}`);
      this.retry = setTimeout(() => void this.start(), this.options.retryMs ?? WATCH_RETRY_MS);
      this.retry.unref?.();
    }
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.watching?.stop();
    this.watching = null;
  }

  /** Whether a connection to the panel is up: events are handed over while it is. */
  setConnected(connected: boolean): void {
    this.connected = connected;
    if (!connected) this.giveUp(this.queue.splice(0));
  }

  take(event: HostContainerEvent): void {
    this.options.autonomy.observe(event);
    if (!this.connected) {
      this.giveUp([event]);
      return;
    }
    this.queue.push(event);
    if (this.queue.length > QUEUE_MAX) this.giveUp(this.queue.splice(0, this.queue.length - QUEUE_MAX));
  }

  /** Not handed to the panel: the runner's to act on. */
  private giveUp(events: HostContainerEvent[]): void {
    for (const event of events) {
      void this.options.autonomy.alone(event).catch((err) =>
        this.options.log?.(`Acting on an event alone failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  }

  /** Hands what is waiting to the panel with `post`. */
  async flush(post: (body: { type: "container"; events: HostContainerEvent[] }) => Promise<void>): Promise<void> {
    while (this.connected && this.queue.length) {
      // As many as fit in a body the panel takes.
      let count = 0;
      let bytes = 64;
      while (count < Math.min(EVENTS_MAX, this.queue.length)) {
        bytes += Buffer.byteLength(JSON.stringify(this.queue[count])) + 1;
        if (bytes > EVENTS_BODY_MAX_BYTES && count > 0) break;
        count++;
      }
      const batch = this.queue.splice(0, count);
      try {
        await post({ type: "container", events: batch });
      } catch (err) {
        this.options.log?.(`Could not hand events to the panel: ${err instanceof Error ? err.message : String(err)}`);
        this.giveUp(batch);
        return;
      }
    }
  }
}
