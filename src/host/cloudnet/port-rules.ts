import { OPEN_PORTS_MAX, PORT_MIN, type PortList, type PortSpec } from "../protocol/cloudnet";
import type { CloudnetConfig } from "./config";

/**
 * Which ports the panel may open and close on a CloudNet node. The root
 * helper applies these rules to every request and is the boundary; the
 * runner checks them first for a good error, and the panel for its page.
 *
 *   open  a port below 1024, or a reserved one (either protocol)  RESERVED_PORT
 *   open  the proxy's port over tcp, or one opened already          no change
 *   open  when OPEN_PORTS_MAX are open                              TOO_MANY_PORTS
 *   close an SSH port (either protocol) or the proxy's over tcp     FIXED_PORT
 *   close a port that was not opened                                NOT_OPENED
 *
 * `opened` is what the helper opened itself (its book): only those are ever
 * closed, so nothing the install opened, nor anything an admin opened by
 * hand, is closed from the panel.
 */

/** SSH's ports, CloudNet's node and REST ports and WireGuard's: never opened, on either protocol. */
export function reservedPorts(c: CloudnetConfig): Set<number> {
  return new Set([...c.sshPorts, c.nodePort, c.restPort, c.wireguardPort]);
}

function same(a: PortSpec, b: PortSpec): boolean {
  return a.port === b.port && a.proto === b.proto;
}

function isProxy(spec: PortSpec, c: CloudnetConfig): boolean {
  return spec.port === c.proxyPort && spec.proto === "tcp";
}

/** Why `spec` is not opened, or null when it may be (or already is: then nothing changes). */
export function openProblem(spec: PortSpec, c: CloudnetConfig, opened: PortSpec[]): "RESERVED_PORT" | "TOO_MANY_PORTS" | null {
  if (spec.port < PORT_MIN || reservedPorts(c).has(spec.port)) return "RESERVED_PORT";
  if (isProxy(spec, c) || opened.some((one) => same(one, spec))) return null;
  if (opened.length >= OPEN_PORTS_MAX) return "TOO_MANY_PORTS";
  return null;
}

/** Why `spec` is not closed, or null when it may be. */
export function closeProblem(spec: PortSpec, c: CloudnetConfig, opened: PortSpec[]): "FIXED_PORT" | "NOT_OPENED" | null {
  if (c.sshPorts.includes(spec.port) || isProxy(spec, c)) return "FIXED_PORT";
  if (!opened.some((one) => same(one, spec))) return "NOT_OPENED";
  return null;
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
