import "server-only";

/**
 * The open streams of node consoles (#57), by user and node: a tab each, and
 * CONSOLE_STREAMS_MAX at most. One more ends the oldest, whose page is told
 * that it was replaced and then waits for its user: it does not connect
 * again by itself, or the tabs would end each other in turn for ever.
 */
export const CONSOLE_STREAMS_MAX = 10;

declare global {
  /** What ends each stream, the oldest first. */
  var aetheraConsoleStreams: Map<string, Set<() => void>> | undefined;
}

/**
 * Counts a stream that opens; `replaced` is called, once, if it has to make
 * room later. Call what is returned when the stream has ended.
 */
export function holdConsoleStream(userId: string, nodeId: string, replaced: () => void): () => void {
  const all = (globalThis.aetheraConsoleStreams ??= new Map());
  const key = `${userId}:${nodeId}`;
  const mine = all.get(key) ?? new Set<() => void>();
  all.set(key, mine);
  // Its own function, so the same `replaced` twice is two streams.
  const end = () => replaced();
  mine.add(end);
  for (const oldest of mine) {
    if (mine.size <= CONSOLE_STREAMS_MAX) break;
    mine.delete(oldest);
    oldest();
  }
  return () => {
    mine.delete(end);
    if (mine.size === 0 && all.get(key) === mine) all.delete(key);
  };
}
