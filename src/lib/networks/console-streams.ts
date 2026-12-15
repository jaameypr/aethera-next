import "server-only";

/**
 * The open streams of a user, so that nobody keeps a node busy by opening
 * tab after tab: CONSOLE_STREAMS_MAX at most of one thing (a node's console
 * (#57), a service's, a network's state), a tab each, and NETWORK_STREAMS_MAX
 * at most of all of one network together, as each console that is followed is
 * a question every second to a CloudNet that answers one at a time. One more
 * ends the oldest, whose page is told that it was replaced and then waits for
 * its user: it does not connect again by itself, or the tabs would end each
 * other in turn for ever.
 */
export const CONSOLE_STREAMS_MAX = 10;
export const NETWORK_STREAMS_MAX = 20;

declare global {
  /** What ends each stream, the oldest first. */
  var aetheraConsoleStreams: Map<string, Set<() => void>> | undefined;
}

/**
 * Counts a stream of `of` that opens in a network; `replaced` is called,
 * once, if it has to make room later. Call what is returned when the stream
 * has ended.
 */
export function holdConsoleStream(userId: string, networkId: string, of: string, replaced: () => void): () => void {
  const all = (globalThis.aetheraConsoleStreams ??= new Map());
  const limits: [string, number][] = [
    [`${userId}:${of}`, CONSOLE_STREAMS_MAX],
    [`${userId}:all:${networkId}`, NETWORK_STREAMS_MAX],
  ];
  const leave = () => {
    for (const [key] of limits) {
      const mine = all.get(key);
      if (mine?.delete(end) && mine.size === 0) all.delete(key);
    }
  };
  // Its own function, so the same `replaced` twice is two streams.
  const end = () => {
    leave();
    replaced();
  };
  for (const [key, max] of limits) {
    const mine = all.get(key) ?? new Set<() => void>();
    all.set(key, mine.add(end));
    for (const oldest of mine) {
      if (mine.size <= max) break;
      oldest();
    }
  }
  return leave;
}
