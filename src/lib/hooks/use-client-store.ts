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
/** Flags set while the browser keeps no localStorage (blocked, or none at all). */
const flagsInMemory = new Map<string, boolean>();

/** The browser's localStorage, or null where it is missing or refused. */
function storage(): Storage | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readFlag(key: string): boolean {
  try {
    const stored = storage();
    if (stored) return stored.getItem(key) === "1";
  } catch {
    // A refused read counts as not set.
  }
  return flagsInMemory.get(key) ?? false;
}

/** A boolean persisted in localStorage, shared across tabs. Without storage it lasts the page. */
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
    () => readFlag(key),
    () => false,
  );

  const set = (next: boolean) => {
    flagsInMemory.set(key, next);
    try {
      storage()?.setItem(key, next ? "1" : "0");
    } catch {
      // Kept in memory for this page.
    }
    flagListeners.forEach((notify) => notify());
  };

  return [value, set];
}

const textListeners = new Set<() => void>();
/** Texts set while the browser keeps no localStorage. */
const textsInMemory = new Map<string, string>();

function readText(key: string): string | null {
  try {
    const stored = storage();
    if (stored) return stored.getItem(key);
  } catch {
    // A refused read counts as not set.
  }
  return textsInMemory.get(key) ?? null;
}

/** A short text persisted in localStorage, as useStoredFlag keeps a boolean; null before it was set, and on the server. */
export function useStoredText(key: string): [string | null, (next: string) => void] {
  const value = useSyncExternalStore(
    (onChange) => {
      textListeners.add(onChange);
      window.addEventListener("storage", onChange);
      return () => {
        textListeners.delete(onChange);
        window.removeEventListener("storage", onChange);
      };
    },
    () => readText(key),
    () => null,
  );

  const set = (next: string) => {
    textsInMemory.set(key, next);
    try {
      storage()?.setItem(key, next);
    } catch {
      // Kept in memory for this page.
    }
    textListeners.forEach((notify) => notify());
  };

  return [value, set];
}
