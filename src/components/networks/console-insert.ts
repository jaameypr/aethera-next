/**
 * Puts a command into the input of a network's console from another part of
 * the panel (the first steps). It is never sent: that is the user's own
 * press of Enter.
 *
 * Where no console of that network is on the page, the command waits for the
 * next one, so that a page can put it there and then go to the console. It
 * is kept in this tab's memory, not in an address: a link could otherwise
 * fill the console of whoever opens it.
 */
type Taker = (command: string) => void;

/** The consoles on the page, by the network's key; the newest last. */
const takers = new Map<string, Taker[]>();
let waiting: { networkKey: string; command: string } | null = null;

/** Puts `command` into the console of the network; false: it waits for one. */
export function insertIntoConsole(networkKey: string, command: string): boolean {
  const taker = takers.get(networkKey)?.at(-1);
  waiting = taker ? null : { networkKey, command };
  taker?.(command);
  return taker !== undefined;
}

/** The console of the network is on the page and takes commands, the one that waits first. The answer ends that. */
export function takeConsoleInserts(networkKey: string, taker: Taker): () => void {
  takers.set(networkKey, [...(takers.get(networkKey) ?? []), taker]);
  if (waiting) {
    const { networkKey: meant, command } = waiting;
    waiting = null;
    if (meant === networkKey) taker(command);
  }
  return () => {
    const left = (takers.get(networkKey) ?? []).filter((one) => one !== taker);
    if (left.length > 0) takers.set(networkKey, left);
    else takers.delete(networkKey);
  };
}
