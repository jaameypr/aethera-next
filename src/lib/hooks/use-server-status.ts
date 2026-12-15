"use client";

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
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

/** What the page was rendered with: the starting point of the status. */
export interface InitialServerStatus {
  status: string;
  containerStatus?: string;
  hostReachable?: boolean;
  reachable?: false;
}

const SharedStatus = createContext<{ serverId: string; live: LiveServerStatus } | null>(null);

/**
 * The one poller of a server's page. Everything under it that reads this
 * server's status (the address badge in the header, the tabs) shares it, so
 * the page asks the panel once per interval: each answer inspects the
 * container, and on a node it is an order over the runner's connection.
 */
export function ServerStatusProvider({
  serverId,
  initial,
  children,
}: {
  serverId: string;
  initial: InitialServerStatus;
  children?: ReactNode;
}) {
  const live = usePolledStatus(serverId, initial, true);
  const value = useMemo(() => ({ serverId, live }), [serverId, live]);
  return createElement(SharedStatus.Provider, { value }, children);
}

/** The status the page's ServerStatusProvider keeps for this server; null outside one. */
export function useSharedServerStatus(serverId: string): LiveServerStatus | null {
  const shared = useContext(SharedStatus);
  return shared?.serverId === serverId ? shared.live : null;
}

/**
 * A server's status, kept current for as long as the page is open: one poller
 * for the whole server page, so every tab shows the same thing. Under a
 * ServerStatusProvider for the server it reads the provider's; elsewhere it
 * polls itself.
 */
export function useServerStatus(serverId: string, initial: InitialServerStatus): LiveServerStatus {
  const shared = useSharedServerStatus(serverId);
  const own = usePolledStatus(serverId, initial, shared === null);
  return shared ?? own;
}

/** The poller itself; it asks nothing while `enabled` is false. */
function usePolledStatus(serverId: string, initial: InitialServerStatus, enabled: boolean): LiveServerStatus {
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
    if (!enabled) return;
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
  }, [serverId, enabled]);

  const begin = useCallback<LiveServerStatus["begin"]>(
    (transitional) => poller.current?.begin(transitional) ?? (() => {}),
    [],
  );
  const refresh = useCallback(() => void poller.current?.poll(), []);

  return useMemo(() => ({ ...snapshot, begin, refresh }), [snapshot, begin, refresh]);
}
