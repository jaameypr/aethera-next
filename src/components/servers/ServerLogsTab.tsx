"use client";

import { useServerLogs } from "@/lib/hooks/use-server-logs";
import { LogsView } from "./logs-view";

/** The log of a Docker server: its container's, live. */
export function ServerLogsTab({
  serverId,
  serverStatus,
}: {
  serverId: string;
  serverStatus: string;
}) {
  // Stays connected while the server is starting, running or stopping; the
  // log of a stopped or crashed server is read once.
  const { logs, connected, clear } = useServerLogs(serverId, {
    live: serverStatus === "running" || serverStatus === "starting" || serverStatus === "stopping",
    maxLines: 1000,
  });
  return <LogsView source={{ logs, connected, clear, hasStreams: true }} />;
}
