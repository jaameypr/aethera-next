"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ClusterView } from "@/lib/networks/cluster-types";

/** While a change is under way its steps are followed; else the tab only keeps up. */
const JOB_POLL_MS = 2_500;
const IDLE_POLL_MS = 15_000;

/**
 * A network's cluster for its Nodes tab (#63), asked again while the tab is
 * open. `failed` says that the last answer did not come; what is shown then
 * is the one before. `onJobEnd` is called when a change that was under way
 * has ended, as the list of nodes is another one then.
 */
export function useNetworkCluster(networkKey: string, onJobEnd: () => void) {
  const [view, setView] = useState<ClusterView | null>(null);
  const [failed, setFailed] = useState(false);
  const ended = useRef(onJobEnd);
  useEffect(() => {
    ended.current = onJobEnd;
  });
  const wasRunning = useRef(false);
  const alive = useRef(true);
  // Only the newest answer counts, whichever comes last.
  const asked = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const res = await fetch(`/api/networks/${networkKey}/cluster`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as ClusterView;
      if (!alive.current || mine !== asked.current) return;
      setView(body);
      setFailed(false);
      const running = body.job?.state === "running";
      if (wasRunning.current && !running) ended.current();
      wasRunning.current = running;
    } catch {
      if (alive.current && mine === asked.current) setFailed(true);
    }
  }, [networkKey]);

  // Also while a node is being told to shut a revoked one out: that takes a moment.
  const running = view?.job?.state === "running" || view?.stillIn.some((one) => one.online) === true;
  useEffect(() => {
    alive.current = true;
    void reload();
    return () => {
      alive.current = false;
    };
  }, [reload]);
  useEffect(() => {
    const timer = setInterval(() => void reload(), running ? JOB_POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [reload, running]);

  return { view, failed, reload };
}
