"use client";

import { useSyncExternalStore } from "react";

/**
 * Small browser-state hooks built on useSyncExternalStore, so reading
 * localStorage / matchMedia never needs a setState-in-effect and the
 * server render always has a defined fallback.
 */

const noopSubscribe = () => () => {};

/** `true` when the media query matches. Server render: `fallback`. */
export function useMediaQuery(query: string, fallback = false): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => fallback,
  );
}

/** Apple platforms use ⌘ where others use Ctrl. */
export function useIsApplePlatform(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => /Mac|iPhone|iPad/.test(navigator.platform),
    () => false,
  );
}

const flagListeners = new Set<() => void>();

/** A boolean persisted in localStorage, shared across tabs. */
export function useStoredFlag(key: string): [boolean, (next: boolean) => void] {
  const value = useSyncExternalStore(
    (onChange) => {
      flagListeners.add(onChange);
      window.addEventListener("storage", onChange);
      return () => {
        flagListeners.delete(onChange);
        window.removeEventListener("storage", onChange);
      };
    },
    () => window.localStorage.getItem(key) === "1",
    () => false,
  );

  const set = (next: boolean) => {
    window.localStorage.setItem(key, next ? "1" : "0");
    flagListeners.forEach((notify) => notify());
  };

  return [value, set];
}
