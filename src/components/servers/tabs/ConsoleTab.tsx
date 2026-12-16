"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useLocale } from "@/context/locale-context";
import { useServerLogs } from "@/lib/hooks/use-server-logs";
import { ConsoleView } from "../console-view";

interface ConsoleTabProps {
  serverId: string;
  projectKey: string;
  serverStatus: string;
  /** False while the server's node cannot be reached: no command is offered. */
  hostReachable?: boolean;
}

const HISTORY_KEY_PREFIX = "aethera:console-history:";
const HISTORY_MAX = 20;

/** The console of a Docker server: its container's log, and commands through the server's console route. */
export function ConsoleTab({ serverId, serverStatus, hostReachable }: ConsoleTabProps) {
  const { t } = useLocale();
  const [history, setHistory] = useState<string[]>([]);
  const away = hostReachable === false;
  const isRunning = serverStatus === "running";
  const historyKey = `${HISTORY_KEY_PREFIX}${serverId}`;

  // The log arrives as a stream, line by line as the server writes it. It
  // stays connected while the server is starting, running or stopping; for a
  // stopped or crashed server the last output is read once.
  const {
    logs: lines,
    connected,
    loading,
    reload,
  } = useServerLogs(serverId, {
    live: serverStatus === "running" || serverStatus === "starting" || serverStatus === "stopping",
    maxLines: 500,
  });

  // Restore command history from localStorage on mount.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(historyKey);
      if (raw) setHistory(JSON.parse(raw) as string[]);
    } catch {
      // ignore unavailable/quota-exceeded storage
    }
  }, [historyKey]);

  function pushHistory(cmd: string) {
    setHistory((prev) => {
      // Drop a duplicate of the immediately previous entry, cap at HISTORY_MAX.
      const deduped = prev[prev.length - 1] === cmd ? prev : [...prev, cmd];
      const next = deduped.slice(-HISTORY_MAX);
      try {
        localStorage.setItem(historyKey, JSON.stringify(next));
      } catch {
        // ignore unavailable/quota-exceeded storage
      }
      return next;
    });
  }

  async function send(cmd: string): Promise<boolean> {
    pushHistory(cmd);
    try {
      const res = await fetch(`/api/servers/${serverId}/console`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: cmd }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        toast.error(body.error ?? t("servers.console.sendFailed"));
        return false;
      }
      return true;
    } catch {
      toast.error(t("servers.console.networkError"));
      return false;
    }
  }

  return (
    <ConsoleView
      source={{
        lines,
        connected,
        loading,
        reload,
        canSend: isRunning && !away,
        placeholder: away
          ? t("servers.hosts.noAction")
          : isRunning
            ? t("servers.console.placeholder")
            : t("servers.console.serverMustRun"),
        history,
        send,
      }}
    />
  );
}
