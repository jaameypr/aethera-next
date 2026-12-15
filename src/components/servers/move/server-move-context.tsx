"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { MoveView } from "@/lib/moves/types";
import { MOVE_BUSY } from "./move-text";

export interface ServerMoveState {
  serverId: string;
  /** The server's latest move worth showing; null for none. */
  move: MoveView | null;
  /** Asks the panel for the move again (after an action of this page). */
  reload: () => Promise<void>;
  /** Renders the page again from the server's record (after an action of this page). */
  refreshPage: () => void;
}

const ServerMoveContext = createContext<ServerMoveState | null>(null);

/** The server's latest move; undefined when the panel could not be asked or said no. */
async function fetchMove(serverId: string): Promise<MoveView | null | undefined> {
  try {
    const res = await fetch(`/api/servers/${serverId}/move`, { cache: "no-store" });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { move?: MoveView | null };
    return body.move ?? null;
  } catch {
    return undefined;
  }
}

/**
 * The server's move, for the whole server page: the status at the top and
 * "Move to…" in the settings read the same one. Asked for once, and every
 * `pollMs` while the move goes on. When it ends the page is rendered again:
 * the server is on another host now, or back.
 */
export function ServerMoveProvider({
  serverId,
  pollMs = 2_000,
  children,
}: {
  serverId: string;
  pollMs?: number;
  children: ReactNode;
}) {
  const router = useRouter();
  const [move, setMove] = useState<MoveView | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);

  const show = useCallback(
    (next: MoveView | null) => {
      const wasBusy = busy.current;
      busy.current = !!next && MOVE_BUSY.has(next.state);
      setMove(next);
      if (wasBusy && !busy.current) router.refresh();
    },
    [router],
  );

  const reload = useCallback(async () => {
    const next = await fetchMove(serverId);
    if (next !== undefined && mounted.current) show(next);
  }, [serverId, show]);

  useEffect(() => {
    mounted.current = true;
    void fetchMove(serverId).then((next) => {
      if (next !== undefined && mounted.current) show(next);
    });
    return () => {
      mounted.current = false;
    };
  }, [serverId, show]);

  // Followed too while backups made on the target are moved back.
  const going = !!move && (MOVE_BUSY.has(move.state) || !!move.targetBackups?.moving);
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(() => void reload(), pollMs);
    return () => clearInterval(timer);
  }, [going, pollMs, reload]);

  const refreshPage = useCallback(() => router.refresh(), [router]);
  const value = useMemo(
    () => ({ serverId, move, reload, refreshPage }),
    [serverId, move, reload, refreshPage],
  );
  return <ServerMoveContext.Provider value={value}>{children}</ServerMoveContext.Provider>;
}

/** The server's move, or null outside a server page. */
export function useServerMove(): ServerMoveState | null {
  return useContext(ServerMoveContext);
}
