import { vi } from "vitest";

/**
 * A localStorage of the test's own, empty. Node 26 has one by itself, which
 * is undefined unless Node is told a file for it, and jsdom's does not
 * replace it: a page then keeps what it would store in memory, over the end
 * of a test.
 */
export function stubStorage(): Map<string, string> {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
    clear: () => kept.clear(),
  });
  return kept;
}
