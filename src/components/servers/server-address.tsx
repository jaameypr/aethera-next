"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { useLocale } from "@/context/locale-context";

/** How often a routed server asks whether its host's router still runs. */
const ASK_EVERY_MS = 15_000;

/**
 * The address badge of a server's page. A routed server shows `name.domain`
 * (no port); while its host's router is not running and the server runs, a
 * second badge says it cannot be reached. The server's own status stays what
 * it is.
 */
export function ServerAddress({
  serverId,
  address,
  routed,
  hostName,
  notReachable,
}: {
  serverId: string;
  address: string;
  routed: boolean;
  /** The host's name; empty for the panel's machine. */
  hostName: string;
  /** As rendered: routed, running and its router is not. */
  notReachable: boolean;
}) {
  const { t } = useLocale();
  const [down, setDown] = useState(notReachable);

  useEffect(() => {
    setDown(notReachable);
  }, [notReachable]);

  // The router can stop or come back while the page is open.
  useEffect(() => {
    if (!routed) return;
    let live = true;
    const timer = setInterval(async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch(`/api/servers/${serverId}/status`, { cache: "no-store" });
        if (!res.ok) return;
        const status = (await res.json()) as { reachable?: false };
        if (live) setDown(status.reachable === false);
      } catch {
        // The next answer decides.
      }
    }, ASK_EVERY_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [routed, serverId]);

  return (
    <>
      <Badge variant="outline" className="font-mono font-medium">
        {address}
      </Badge>
      {down && (
        <Badge
          variant="warning"
          className="font-medium"
          title={t("servers.page.notReachableTitle", { host: hostName || t("servers.hosts.local") })}
        >
          {t("servers.page.notReachable")}
        </Badge>
      )}
    </>
  );
}
