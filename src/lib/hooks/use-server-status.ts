"use client";

import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { HoppingSheep, withMob } from "@/components/ui/mob-sprites";
import { useLocale } from "@/context/locale-context";
import {
  createStatusPoller,
  type ServerStatus,
  type StatusPoller,
  type StatusSnapshot,
} from "@/lib/servers/status-poller";

export interface LiveServerStatus extends StatusSnapshot {
  /**
   * Call when the user asks for a start or stop, before sending the request.
   * Shows the transitional status at once; call the returned function with
   * whether the panel accepted the request.
   */
  begin: (transitional: "starting" | "stopping") => (accepted: boolean) => void;
  /** Asks the panel now instead of at the next poll, after something was changed. */
  refresh: () => void;
}

/**
 * A server's status, kept current for as long as the page is open: one poller
 * for the whole server page, so every tab shows the same thing.
 */
export function useServerStatus(
  serverId: string,
  initial: { status: string; containerStatus?: string; hostReachable?: boolean; reachable?: false },
): LiveServerStatus {
  const router = useRouter();
  const { t } = useLocale();

  const [snapshot, setSnapshot] = useState<StatusSnapshot>(() => ({
    status: initial.status as ServerStatus,
    containerStatus: initial.containerStatus,
    hostReachable: initial.hostReachable,
    reachable: initial.reachable,
  }));
  const poller = useRef<StatusPoller | null>(null);

  // What the page was rendered with; only the starting point.
  const initialRef = useRef(snapshot);

  const onSettled = useRef<(next: StatusSnapshot) => void>(() => {});
  useEffect(() => {
    onSettled.current = (next) => {
      if (next.status === "error") {
        toast.error(t("servers.overview.opFailed"), { description: next.containerStatus });
      }
      // Only reported when it was something else before: a start, a restart
      // or a recovery has really finished.
      if (next.status === "running") {
        toast.success(t("servers.overview.onlineToast"), withMob(createElement(HoppingSheep)));
      }
      // The rest of the page (container id, what may be edited) is rendered
      // on the server from the same record.
      router.refresh();
    };
  });

  useEffect(() => {
    const instance = createStatusPoller({
      initial: initialRef.current,
      fetchStatus: async () => {
        const res = await fetch(`/api/servers/${serverId}/status`, { cache: "no-store" });
        if (!res.ok) return null;
        return (await res.json()) as StatusSnapshot;
      },
      onChange: setSnapshot,
      onSettled: (next) => onSettled.current(next),
      isActive: () => document.visibilityState === "visible",
    });
    poller.current = instance;
    instance.start();

    // The page may have been rendered a while ago (back/forward cache, a tab
    // that was asleep): ask right away, and again whenever it comes back.
    void instance.poll();
    const onVisible = () => {
      if (document.visibilityState === "visible") void instance.poll();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      instance.stop();
      poller.current = null;
    };
  }, [serverId]);

  const begin = useCallback<LiveServerStatus["begin"]>(
    (transitional) => poller.current?.begin(transitional) ?? (() => {}),
    [],
  );
  const refresh = useCallback(() => void poller.current?.poll(), []);

  return { ...snapshot, begin, refresh };
}
