import {
  CLOUDNET_NODE_PORT,
  CLOUDNET_REST_PORT,
  OPEN_PORTS_MAX,
  PORT_MIN,
  WIREGUARD_PORT,
  type PortList,
  type PortSpec,
} from "../protocol/cloudnet";
import type { CloudnetConfig } from "./config";

/**
 * Which ports the panel may open and close on a CloudNet node. The root
 * helper applies these rules to every request and is the boundary; the
 * runner checks them first for a good error, and the panel for its page.
 *
 *   any   change on the panel's own machine (#64)                 FIREWALL_NOT_OURS
 *   open  a port below 1024, or a reserved one (either protocol)  RESERVED_PORT
 *   open  the proxy's port over tcp, or one opened already          no change
 *   open  when OPEN_PORTS_MAX are open                              TOO_MANY_PORTS
 *   open  a port the owner opened in ufw by hand (helper only)      OPEN_OUTSIDE_PANEL
 *   close an SSH port (either protocol) or the proxy's over tcp     FIXED_PORT
 *   close a port that was not opened                                NOT_OPENED
 *
 * `opened` is what the helper opened itself (its book): only those are ever
 * closed, so nothing the install opened, nor anything an admin opened by
 * hand, is closed from the panel.
 */

/**
 * SSH's ports, CloudNet's node and REST ports and WireGuard's: never opened,
 * on either protocol. CloudNet's own are reserved at their usual numbers
 * (1410, 2812, 51820) whatever the config says, and at the config's too:
 * CloudNet's listeners come from its unit and its REST module's config,
 * not from cloudnet.json, so a config that names others never makes them
 * openable.
 */
export function reservedPorts(c: CloudnetConfig): Set<number> {
  return new Set([
    ...c.sshPorts,
    CLOUDNET_NODE_PORT,
    CLOUDNET_REST_PORT,
    WIREGUARD_PORT,
    c.nodePort,
    c.restPort,
    c.wireguardPort,
  ]);
}

function same(a: PortSpec, b: PortSpec): boolean {
  return a.port === b.port && a.proto === b.proto;
}

function isProxy(spec: PortSpec, c: CloudnetConfig): boolean {
  return spec.port === c.proxyPort && spec.proto === "tcp";
}

/** Whether `spec` is never opened: below 1024 or reserved, on either protocol. Needs no book. */
export function isReserved(spec: PortSpec, c: CloudnetConfig): boolean {
  return spec.port < PORT_MIN || reservedPorts(c).has(spec.port);
}

/** Whether `spec` is never closed: an SSH port on either protocol, or the proxy's over tcp. Needs no book. */
export function isFixed(spec: PortSpec, c: CloudnetConfig): boolean {
  return c.sshPorts.includes(spec.port) || isProxy(spec, c);
}

/** Whether `spec` is open already: the proxy's over tcp, or one opened. Opening it changes nothing. */
export function alreadyOpen(spec: PortSpec, c: CloudnetConfig, opened: readonly PortSpec[]): boolean {
  return isProxy(spec, c) || opened.some((one) => same(one, spec));
}

/**
 * Whether no port of this node is opened or closed from the panel: it is the
 * one on the panel's own machine, whose firewall is its owner's. The install
 * did not set ufw up there, and it may be off: a rule for it would say a port
 * is open, or closed, that is not.
 */
export function firewallNotOurs(c: CloudnetConfig): boolean {
  return c.local !== undefined;
}

/** Why `spec` is not opened, or null when it may be (or already is: then nothing changes). */
export function openProblem(
  spec: PortSpec,
  c: CloudnetConfig,
  opened: PortSpec[],
): "FIREWALL_NOT_OURS" | "RESERVED_PORT" | "TOO_MANY_PORTS" | null {
  if (firewallNotOurs(c)) return "FIREWALL_NOT_OURS";
  if (isReserved(spec, c)) return "RESERVED_PORT";
  if (alreadyOpen(spec, c, opened)) return null;
  if (opened.length >= OPEN_PORTS_MAX) return "TOO_MANY_PORTS";
  return null;
}

/** Why `spec` is not closed, or null when it may be. */
export function closeProblem(
  spec: PortSpec,
  c: CloudnetConfig,
  opened: PortSpec[],
): "FIREWALL_NOT_OURS" | "FIXED_PORT" | "NOT_OPENED" | null {
  if (firewallNotOurs(c)) return "FIREWALL_NOT_OURS";
  if (isFixed(spec, c)) return "FIXED_PORT";
  if (!opened.some((one) => same(one, spec))) return "NOT_OPENED";
  return null;
}

export type PortProblem = "FIREWALL_NOT_OURS" | "RESERVED_PORT" | "TOO_MANY_PORTS" | "FIXED_PORT" | "NOT_OPENED";

/** What the panel is told when a port is refused: the same words from the runner and from the helper. */
export function problemMessage(problem: PortProblem, spec: PortSpec): string {
  const name = `${spec.port}/${spec.proto}`;
  switch (problem) {
    case "FIREWALL_NOT_OURS":
      return `${name} is not changed: this node is on the panel's own machine, whose firewall is its owner's`;
    case "RESERVED_PORT":
      return `${name} is reserved: SSH's ports, CloudNet's own, WireGuard's and every port below ${PORT_MIN} are never opened from the panel`;
    case "TOO_MANY_PORTS":
      return `${OPEN_PORTS_MAX} ports are open on this node already: close one before you open ${name}`;
    case "FIXED_PORT":
      return `${name} stays as the install set it: SSH's ports and the proxy's are never closed from the panel`;
    case "NOT_OPENED":
      return `${name} was not opened from the panel, so it is not closed from it`;
  }
}

function byPort(a: PortSpec, b: PortSpec): number {
  return a.port - b.port || (a.proto === b.proto ? 0 : a.proto === "tcp" ? -1 : 1);
}

/** The ports open on the node: those opened, and SSH's and the proxy's as fixed over tcp; each sorted. */
export function portList(c: CloudnetConfig, opened: PortSpec[]): PortList {
  const fixed: PortList["fixed"] = [
    ...c.sshPorts.map((port) => ({ port, proto: "tcp" as const, reason: "ssh" as const })),
    { port: c.proxyPort, proto: "tcp", reason: "proxy" },
  ];
  return {
    opened: opened.map((one) => ({ port: one.port, proto: one.proto })).sort(byPort),
    fixed: fixed.sort(byPort),
  };
}
