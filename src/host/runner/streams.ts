import { HostError } from "../errors";
import { STREAMS_MAX, type StreamItem, type StreamPush } from "../protocol/messages";
import { BACKUP_PROGRESS_MESSAGE_MAX } from "../protocol/results";
import type { BackupProgress, ContainerMetrics, LogLine, StreamHandle } from "../types";
import type { RunnerStreamsApi, StreamFeed } from "./handlers";

/**
 * The logs and metrics the panel follows on this node. Each runs under the
 * id the panel gave it; what it brings is kept until the next push to the
 * panel (POST stream), a few times a second, and at most so much per stream:
 * a panel that does not take it loses the oldest lines, the node's memory is
 * never at stake. A stream the panel no longer knows is stopped.
 */

/** Bytes of lines or samples kept per stream between two pushes. */
export const STREAM_BUFFER_BYTES = 2 * 1024 * 1024;
/** Bytes of one push, at most (the panel takes a little more). */
export const PUSH_BYTES = 1536 * 1024;

interface Open {
  handle: StreamHandle | null;
  lines: LogLine[];
  metrics: ContainerMetrics[];
  /** How far a job is: only the latest is kept. */
  progress?: BackupProgress;
  bytes: number;
  /** Set once the stream is over: sent once more, then forgotten. */
  end?: string;
  stopped: boolean;
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;

export class RunnerStreams implements RunnerStreamsApi {
  private readonly open_ = new Map<string, Open>();

  constructor(private readonly options: { max?: number; bufferBytes?: number } = {}) {}

  async open(id: string, start: (feed: StreamFeed) => Promise<StreamHandle>): Promise<void> {
    if (this.open_.has(id)) throw new HostError("REFUSED", "A stream of this id is open already");
    if (this.open_.size >= (this.options.max ?? STREAMS_MAX)) {
      throw new HostError("TOO_LARGE", "This node follows as many logs and metrics as it may");
    }
    const entry: Open = { handle: null, lines: [], metrics: [], bytes: 0, stopped: false };
    this.open_.set(id, entry);
    const cap = this.options.bufferBytes ?? STREAM_BUFFER_BYTES;
    const keep = (list: unknown[], item: unknown) => {
      if (entry.end !== undefined || entry.stopped) return;
      list.push(item);
      entry.bytes += size(item);
      // The oldest go first.
      while (entry.bytes > cap && (entry.lines.length || entry.metrics.length)) {
        const dropped = entry.lines.length ? entry.lines.shift() : entry.metrics.shift();
        entry.bytes -= size(dropped);
      }
    };
    const feed: StreamFeed = {
      line: (line) => keep(entry.lines, line),
      sample: (metrics) => keep(entry.metrics, metrics),
      progress: (p) => {
        if (entry.end !== undefined || entry.stopped) return;
        const percent = Number.isFinite(p.percent) ? Math.min(Math.max(p.percent, 0), 100) : 0;
        entry.progress = { percent, message: String(p.message).slice(0, BACKUP_PROGRESS_MESSAGE_MAX) };
      },
      end: (reason) => {
        if (entry.end === undefined) entry.end = reason.slice(0, 500) || "The stream ended";
      },
    };
    try {
      const handle = await start(feed);
      if (entry.stopped) handle.stop();
      else entry.handle = handle;
    } catch (err) {
      this.open_.delete(id);
      throw err;
    }
  }

  stop(id: string): void {
    const entry = this.open_.get(id);
    if (!entry) return;
    entry.stopped = true;
    this.open_.delete(id);
    try {
      entry.handle?.stop();
    } catch {
      // gone already
    }
  }

  stopAll(): void {
    for (const id of [...this.open_.keys()]) this.stop(id);
  }

  ids(): string[] {
    return [...this.open_.keys()];
  }

  /** Whether there is anything to push now. */
  hasData(): boolean {
    for (const entry of this.open_.values()) {
      if (entry.lines.length || entry.metrics.length || entry.progress || entry.end !== undefined) return true;
    }
    return false;
  }

  /**
   * What to push now, at most PUSH_BYTES of it: what is left stays for the
   * next push. A stream that ended is in it once more, with its end, and then
   * forgotten.
   */
  take(maxBytes = PUSH_BYTES): StreamPush {
    const items: StreamItem[] = [];
    let total = 64;
    for (const [id, entry] of this.open_) {
      total += 64 + id.length;
      if (total > maxBytes) break;
      const lines: LogLine[] = [];
      while (entry.lines.length && lines.length < 10_000) {
        const s = size(entry.lines[0]);
        if (total + s > maxBytes && lines.length) break;
        total += s;
        entry.bytes -= s;
        lines.push(entry.lines.shift()!);
      }
      const metrics: ContainerMetrics[] = [];
      while (entry.metrics.length && metrics.length < 600) {
        const s = size(entry.metrics[0]);
        if (total + s > maxBytes) break;
        total += s;
        entry.bytes -= s;
        metrics.push(entry.metrics.shift()!);
      }
      const progress = entry.progress;
      entry.progress = undefined;
      const drained = !entry.lines.length && !entry.metrics.length;
      const end = drained ? entry.end : undefined;
      if (lines.length || metrics.length || progress || end !== undefined) {
        items.push({
          stream: id,
          ...(lines.length ? { lines } : {}),
          ...(metrics.length ? { metrics } : {}),
          ...(progress ? { progress: [progress] } : {}),
          ...(end !== undefined ? { end } : {}),
        });
      }
      if (end !== undefined) this.stop(id);
    }
    return { items, alive: this.ids() };
  }
}
