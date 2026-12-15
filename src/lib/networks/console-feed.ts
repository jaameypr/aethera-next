import "server-only";

import { isHostError } from "@/host/errors";
import { HttpError } from "@/lib/api/errors";
import { cloudnetLogLines } from "./cloudnet-client";
import { newConsoleLines, sanitizeConsoleLine } from "./console-text";

/**
 * The live log of a CloudNet node (#57), one feed for everyone who watches
 * it. CloudNet's REST API has no stream the relay could carry, so the panel
 * asks for the last lines (CloudNet keeps 128) every second and passes on
 * what is new; more than that in one second shows as a gap.
 *
 * A node is asked only while someone watches, and never twice at once, not
 * even when the page is opened and closed while a question still hangs: its
 * orders wait in one line with everyone else's. What is passed on is plain
 * text (sanitizeConsoleLine). It holds what CloudNet logs by itself; the
 * answers of commands sent from the panel are not in its log.
 */

export const CONSOLE_POLL_MS = 1000;
/** After a failure. */
export const CONSOLE_RETRY_MS = 5000;
/** How often an open stream looks whether its user may still watch. */
export const CONSOLE_RECHECK_MS = 30_000;

export type ConsoleFeedEvent =
  /** The window as it is: what a new subscriber starts with. */
  | { type: "snapshot"; lines: string[] }
  /** What is new; with `gap`, lines before it were missed. */
  | { type: "lines"; lines: string[]; gap: boolean }
  /** Whether the node's console can be read, when that changed; the code of the failure, never its text. */
  | { type: "state"; reachable: boolean; code?: string };

type Listener = (event: ConsoleFeedEvent) => void;

interface Feed {
  listeners: Set<Listener>;
  /** The last window as CloudNet gave it; null before the first. */
  window: string[] | null;
  /** The code of the failure, while the console cannot be read. */
  failure: string | null;
  asking: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

declare global {
  var aetheraConsoleFeeds: Map<string, Feed> | undefined;
}

function feeds(): Map<string, Feed> {
  return (globalThis.aetheraConsoleFeeds ??= new Map());
}

function tell(feed: Feed, event: ConsoleFeedEvent): void {
  for (const listener of [...feed.listeners]) tellOne(listener, event);
}

function tellOne(listener: Listener, event: ConsoleFeedEvent): void {
  try {
    listener(event);
  } catch (err) {
    console.warn("[networks] A console's listener failed:", err);
  }
}

const snapshot = (window: readonly string[]): ConsoleFeedEvent => ({ type: "snapshot", lines: window.map(sanitizeConsoleLine) });

function failureCode(err: unknown): string {
  if ((err instanceof HttpError || isHostError(err)) && err.code) return err.code;
  // A node that is not active (any more) has no code of its own.
  if (err instanceof HttpError && err.statusCode === 404) return "NODE_NOT_FOUND";
  console.warn("[networks] A node's console could not be read:", err);
  return "FAILED";
}

async function ask(nodeId: string, feed: Feed): Promise<void> {
  feed.timer = null;
  feed.asking = true;
  let next: string[] | null = null;
  let failure: string | null = null;
  try {
    next = await cloudnetLogLines(nodeId);
  } catch (err) {
    failure = failureCode(err);
  }
  feed.asking = false;
  // Let go of meanwhile (forgetConsoleFeeds), or nobody watches any more.
  if (feeds().get(nodeId) !== feed) return;
  if (feed.listeners.size === 0) {
    feeds().delete(nodeId);
    return;
  }

  if (next) {
    if (feed.failure !== null) {
      feed.failure = null;
      tell(feed, { type: "state", reachable: true });
    }
    const before = feed.window;
    feed.window = next;
    if (!before) {
      tell(feed, snapshot(next));
    } else {
      const { added, gap } = newConsoleLines(before, next);
      if (added.length > 0) tell(feed, { type: "lines", lines: added.map(sanitizeConsoleLine), gap });
    }
  } else if (failure !== feed.failure) {
    feed.failure = failure;
    tell(feed, { type: "state", reachable: false, code: failure ?? undefined });
  }

  // A listener may have left while it was told.
  if (feeds().get(nodeId) !== feed) return;
  feed.timer = setTimeout(() => void ask(nodeId, feed), next ? CONSOLE_POLL_MS : CONSOLE_RETRY_MS);
  feed.timer.unref?.();
}

/**
 * Watches a node's console until the answered function is called. The
 * listener gets the window so far at once if there is one, and whether the
 * console cannot be read right now; else a snapshot with the first answer.
 */
export function subscribeConsole(nodeId: string, listener: Listener): () => void {
  let feed = feeds().get(nodeId);
  if (!feed) {
    feed = { listeners: new Set(), window: null, failure: null, asking: false, timer: null };
    feeds().set(nodeId, feed);
  }
  const mine = feed;
  // Its own entry, should one listener be given twice.
  const own: Listener = (event) => listener(event);
  mine.listeners.add(own);
  if (mine.window) tellOne(own, snapshot(mine.window));
  if (mine.failure !== null) tellOne(own, { type: "state", reachable: false, code: mine.failure });
  if (!mine.asking && mine.timer === null) void ask(nodeId, mine);

  return () => {
    if (!mine.listeners.delete(own) || mine.listeners.size > 0) return;
    if (mine.timer) clearTimeout(mine.timer);
    mine.timer = null;
    mine.window = null;
    mine.failure = null;
    // A question that still hangs is waited for, so that no second one goes beside it.
    if (!mine.asking && feeds().get(nodeId) === mine) feeds().delete(nodeId);
  };
}

/** For tests: nobody watches anything. */
export function forgetConsoleFeeds(): void {
  for (const feed of feeds().values()) {
    if (feed.timer) clearTimeout(feed.timer);
    feed.listeners.clear();
  }
  feeds().clear();
}
