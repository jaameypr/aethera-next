"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

const POLL_MS = 5_000;

/** server id → status */
type Statuses = Record<string, string>;

function same(a: Statuses, b: Statuses): boolean {
  const ids = Object.keys(a);
  return ids.length === Object.keys(b).length && ids.every((id) => a[id] === b[id]);
}

/**
 * The statuses of a project's servers, kept current while the page is open.
 *
 * `rendered` is what the page was rendered with on the server. When the panel
 * reports something else (a server was started, stopped, crashed, added or
 * removed since) the new statuses are returned at once, and the page is
 * rendered again so that everything else on it (counts, the list itself)
 * follows.
 */
export function useServerStatuses(projectKey: string, rendered: Statuses): Statuses {
  const router = useRouter();
  const [polled, setPolled] = useState<Statuses | null>(null);

  const latest = useRef({ rendered, router });
  useEffect(() => {
    latest.current = { rendered, router };
  });

  useEffect(() => {
    let cancelled = false;
    // What the page was last asked to render again for: once per change, not
    // on every poll until the new render has arrived.
    let refreshedFor: Statuses | null = null;

    async function poll() {
      if (document.visibilityState !== "visible") return;

      let statuses: Statuses | undefined;
      try {
        const res = await fetch(`/api/projects/${projectKey}/servers/status`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        statuses = ((await res.json()) as { statuses?: Statuses }).statuses;
      } catch {
        return; // offline, or the panel is restarting: keep what is known
      }
      if (cancelled || !statuses) return;

      const current = statuses;
      setPolled((previous) => (previous && same(previous, current) ? previous : current));

      const shown = latest.current.rendered;
      if (!same(current, shown) && !(refreshedFor && same(refreshedFor, current))) {
        refreshedFor = current;
        latest.current.router.refresh();
      }
    }

    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [projectKey]);

  return polled ?? rendered;
}
