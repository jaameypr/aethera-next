import "server-only";

import { randomBytes } from "node:crypto";
import { b64url } from "@/host/protocol/codec";
import { STREAM_SILENT_MS, type StreamPush } from "@/host/protocol/messages";
import type { BackupProgress, ContainerMetrics, LogLine } from "@/host/types";

/**
 * The logs and metrics the panel follows on nodes. The panel opens one with
 * an order that names a fresh id; the runner pushes what it brings under that
 * id (POST /api/runner/stream). Only the node a stream was opened on may feed
 * it: an id of another node's stream is answered as unknown, like any id the
 * panel does not know, and the runner stops it.
 *
 * A stream ends when the runner says so, when it has said nothing about it
 * for STREAM_SILENT_MS, when its node connects anew (the runner stopped every
 * stream when its connection ended) and when its node goes offline.
 */

export interface StreamSink {
  line?(line: LogLine): void;
  sample?(metrics: ContainerMetrics): void;
  /** How far a backup job on the node is. */
  progress?(progress: BackupProgress): void;
  end(reason: string): void;
}

interface Open {
  nodeId: string;
  sink: StreamSink;
  lastHeard: number;
}

interface State {
  open: Map<string, Open>;
  sweeper: ReturnType<typeof setInterval> | null;
}

declare global {
  var aetheraNodeStreams: State | undefined;
}

function state(): State {
  return (globalThis.aetheraNodeStreams ??= { open: new Map(), sweeper: null });
}

const SWEEP_EVERY_MS = 5_000;

function end(id: string, reason: string): void {
  const s = state();
  const open = s.open.get(id);
  if (!open) return;
  s.open.delete(id);
  try {
    open.sink.end(reason);
  } catch (err) {
    console.warn("[nodes] Ending a stream failed:", err);
  }
}

function sweep(now = Date.now()): void {
  for (const [id, open] of state().open) {
    if (now - open.lastHeard > STREAM_SILENT_MS) end(id, "The node stopped sending");
  }
}

/** A new stream on a node. Its id goes into the order that opens it. */
export function openStream(nodeId: string, sink: StreamSink): string {
  const s = state();
  const id = b64url(randomBytes(16));
  s.open.set(id, { nodeId, sink, lastHeard: Date.now() });
  if (!s.sweeper) {
    s.sweeper = setInterval(() => sweep(), SWEEP_EVERY_MS);
    s.sweeper.unref?.();
  }
  return id;
}

/** Lets go of a stream without ending its sink. True if it was open. */
export function closeStream(id: string): boolean {
  return state().open.delete(id);
}

/**
 * What a runner pushed: handed to the streams of that node. Returns the ids
 * the runner is to stop: those the panel does not know for that node.
 */
export function deliverStream(nodeId: string, push: StreamPush, now = Date.now()): string[] {
  const s = state();
  const unknown = new Set<string>();
  const mine = (id: string) => {
    const open = s.open.get(id);
    if (!open || open.nodeId !== nodeId) {
      unknown.add(id);
      return null;
    }
    open.lastHeard = now;
    return open;
  };
  for (const id of push.alive) mine(id);
  for (const item of push.items) {
    const open = mine(item.stream);
    if (!open) continue;
    try {
      for (const line of item.lines ?? []) open.sink.line?.(line);
      for (const metrics of item.metrics ?? []) open.sink.sample?.(metrics);
      for (const progress of item.progress ?? []) open.sink.progress?.(progress);
    } catch (err) {
      console.warn("[nodes] Handing on stream data failed:", err);
    }
    if (item.end !== undefined) end(item.stream, item.end);
  }
  return [...unknown];
}

/** Ends every stream of a node. */
export function endStreamsOf(nodeId: string, reason: string): void {
  for (const [id, open] of [...state().open]) if (open.nodeId === nodeId) end(id, reason);
}

/** How many streams a node has open on the panel. */
export function streamCount(nodeId: string): number {
  let n = 0;
  for (const open of state().open.values()) if (open.nodeId === nodeId) n++;
  return n;
}

/** For tests: ends what is silent as of `now`. */
export function sweepStreams(now: number): void {
  sweep(now);
}

export function forgetStreams(): void {
  const s = state();
  s.open.clear();
  if (s.sweeper) clearInterval(s.sweeper);
  s.sweeper = null;
}
