"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** The panel refused the question with this status (401, 403, 404): asking again will not change it. */
export interface PollRefusal {
  status: number;
  code?: string;
}

/**
 * What `url` answers as JSON, asked again every `everyMs` while the page is
 * seen, and at once by refresh(). An answer that comes after a newer question
 * was asked is dropped, so a refresh after a change never shows the state
 * before it. `failed`: the last question got no answer, and `data` is older
 * than it looks.
 */
export function usePolled<T>(
  url: string,
  everyMs: number,
): { data: T | null; failed: boolean; refused: PollRefusal | null; refresh: () => Promise<void> } {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [refused, setRefused] = useState<PollRefusal | null>(null);
  /** The newest question; none after the component went. */
  const newest = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++newest.current;
    const current = () => newest.current === mine;
    try {
      const res = await fetch(url, { cache: "no-store" });
      const body: unknown = await res.json().catch(() => null);
      if (!current()) return;
      if (res.ok && body !== null) {
        setData(body as T);
        setFailed(false);
        setRefused(null);
      } else if (res.status === 401 || res.status === 403 || res.status === 404) {
        const code = (body as { code?: unknown } | null)?.code;
        setRefused({ status: res.status, ...(typeof code === "string" ? { code } : {}) });
      } else {
        setFailed(true);
      }
    } catch {
      if (current()) setFailed(true);
    }
  }, [url]);

  const stopped = refused !== null;
  useEffect(() => {
    if (stopped) return;
    const questions = newest;
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh();
    }, everyMs);
    return () => {
      clearInterval(timer);
      questions.current++;
    };
  }, [refresh, everyMs, stopped]);

  return { data, failed, refused, refresh };
}
