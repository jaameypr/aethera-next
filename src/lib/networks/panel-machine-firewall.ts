import { CLOUDNET_NODE_PORT, WIREGUARD_PORT } from "@/host/protocol/cloudnet";

/**
 * What the owner's own firewall on the panel's machine has to let in when the
 * CloudNet node there is in a cluster (#64): the panel touches no firewall
 * there. It is as narrow as it can be: WireGuard from the other nodes'
 * addresses, and behind it CloudNet's ports on WireGuard's interface alone.
 *
 * Pure, and imported by client components.
 */

/** The interface root's helper makes (WIREGUARD_INTERFACE). */
const INTERFACE = "aethera0";

/** The TCP ports on that interface, as ufw takes them. */
export function clusterPortsOf([from, to]: readonly [from: number, to: number]): string {
  return `${CLOUDNET_NODE_PORT},${from}:${to}`;
}

/** For a machine with ufw, one command a line. `hosts`: where the other nodes are, as literal addresses. */
export function panelFirewallCommands(hosts: readonly string[], servicePorts: readonly [from: number, to: number]): string[] {
  return [
    ...[...new Set(hosts)].map((host) => `sudo ufw allow proto udp from ${host} to any port ${WIREGUARD_PORT}`),
    `sudo ufw allow in on ${INTERFACE} proto tcp to any port ${clusterPortsOf(servicePorts)}`,
  ];
}
