/**
 * The commands a user gave a network's node console (#57) or the console of
 * one of its services (#59), for the arrow keys of that console.
 *
 * In the tab's own storage: it goes with the tab, and two tabs do not write
 * over each other's. Its name has the user in it, so nobody else is shown
 * it, and it goes when the user signs out or the session ends, and when
 * another user's console opens in the tab (clearConsoleHistory): a command
 * may have a password in it. A browser without storage, or one that does not
 * let us use it, just keeps none.
 */
const PREFIX = "aethera:cloudnet-history:";
/** Commands that are kept, at most. */
export const CONSOLE_HISTORY_MAX = 100;

const keyOf = (userId: string, networkKey: string) => `${PREFIX}${userId}:${networkKey}`;

/** What `run` makes of the tab's storage; `otherwise` if there is none, or it fails. */
function withStorage<T>(run: (storage: Storage) => T, otherwise: T): T {
  try {
    return typeof window !== "undefined" && window.sessionStorage ? run(window.sessionStorage) : otherwise;
  } catch {
    return otherwise;
  }
}

/** The oldest first. `networkKey` names the console: `<network>/<service>` for a service's. */
export function readConsoleHistory(userId: string, networkKey: string): string[] {
  return withStorage((storage) => {
    const kept: unknown = JSON.parse(storage.getItem(keyOf(userId, networkKey)) ?? "[]");
    return Array.isArray(kept) ? kept.filter((v): v is string => typeof v === "string").slice(-CONSOLE_HISTORY_MAX) : [];
  }, []);
}

export function writeConsoleHistory(userId: string, networkKey: string, commands: string[]): void {
  withStorage((storage) => storage.setItem(keyOf(userId, networkKey), JSON.stringify(commands)), undefined);
}

/** Forgets every history in this tab, but for those of `keepUserId`. */
export function clearConsoleHistory(keepUserId?: string): void {
  withStorage((storage) => {
    const names = Array.from({ length: storage.length }, (_, i) => storage.key(i));
    for (const name of names) {
      if (name?.startsWith(PREFIX) && (keepUserId === undefined || !name.startsWith(keyOf(keepUserId, "")))) {
        storage.removeItem(name);
      }
    }
  }, undefined);
}
