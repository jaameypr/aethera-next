import { routeHostname } from "@/host/rules/routing";

/**
 * What players type to reach a server: its name under the host's players'
 * domain when it is reached by name, else the host's address and its own
 * port. Null where nothing is known to type (no domain, or no address).
 */
export function serverAddress(
  server: { port: number; route?: { name: string } | null },
  host: { address: string | null; playersDomain: string | null },
): string | null {
  if (server.route?.name) return host.playersDomain ? routeHostname(server.route.name, host.playersDomain) : null;
  return host.address ? `${host.address}:${server.port}` : null;
}
