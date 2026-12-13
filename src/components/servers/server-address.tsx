"use client";

import { Badge } from "@/components/ui/badge";
import { useLocale } from "@/context/locale-context";
import { useSharedServerStatus } from "@/lib/hooks/use-server-status";

/**
 * The address badge of a server's page. A routed server shows `name.domain`
 * (no port); while its host's router is not running and the server runs, a
 * second badge says it cannot be reached. The server's own status stays what
 * it is.
 *
 * The router can stop or come back while the page is open: the badge follows
 * the page's own status poll (ServerStatusProvider), whose answers carry
 * `reachable`. It asks nothing of its own.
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
  /** As rendered: routed, running and its router is not. Used until the page's status poll answers. */
  notReachable: boolean;
}) {
  const { t } = useLocale();
  const live = useSharedServerStatus(serverId);
  const down = routed && (live ? live.reachable === false : notReachable);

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
