"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** How often a host's router state is asked for again, while the page is in view. */
const ASK_EVERY_MS = 15_000;

/**
 * What the panel last heard of a host's router, asked for again now and then
 * but only while the tab is in view, and at once when it comes back. `again`
 * (any value) asks right away when it changes. Each answer is a new object, so
 * a page that shows an older answer of its own can tell when a newer one came.
 */
export function useRouterView<T>(url: string | null, again?: unknown): { view: T | null; reload: () => void } {
  const [view, setView] = useState<T | null>(null);
  const ask = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    if (!url) {
      ask.current = async () => {};
      return;
    }
    let gone = false;
    ask.current = async () => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (res.ok && !gone) setView((await res.json()) as T);
      } catch {
        // The line stays as it was.
      }
    };
    void ask.current();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void ask.current();
    }, ASK_EVERY_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void ask.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      gone = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [url, again]);

  const reload = useCallback(() => void ask.current(), []);
  return { view: url ? view : null, reload };
}
