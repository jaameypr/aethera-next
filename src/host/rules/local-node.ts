import { CLOUDNET_NODE_PORT, CLOUDNET_REST_PORT, PORT_MIN, WIREGUARD_PORT } from "../protocol/cloudnet";

/**
 * The CloudNet node on the panel's own machine ("force mode", #64): which
 * ports are CloudNet's there, and how the machine proves that it is the
 * panel's. One such node at most runs beside the panel, its database and its
 * Docker servers, so its ports are fixed at the install and every server on
 * that machine keeps clear of them.
 *
 * Pure: it is bundled into the panel and into the CloudNet runner, and the
 * install script takes its numbers from here.
 */

/** A range of ports, both ends in it. */
export type PortRange = readonly [from: number, to: number];

export interface LocalPorts {
  /** Where the proxy listens, over tcp. */
  proxyPort: number;
  /** Where CloudNet's services listen, over tcp and udp. */
  servicePorts: PortRange;
}

export const LOCAL_PROXY_PORT_DEFAULT = 44950;
/** From CloudNet's own first port for servers (44955) on, so a task fits without any setup. */
export const LOCAL_SERVICE_PORTS_DEFAULT: PortRange = [44955, 45954];
/** CloudNet counts up from a task's start port (44955 for a server): a range below it is never reached. */
export const LOCAL_SERVICE_PORT_MIN = 44955;
export const LOCAL_SERVICE_PORTS_LEAST = 100;
export const LOCAL_SERVICE_PORTS_MOST = 2000;
/** The least memory, in MB, all of CloudNet may have there. */
export const LOCAL_MEMORY_MIN_MB = 1536;
/** The volume the install makes in the panel's Docker to prove where it runs, and the label that holds the proof. */
export const LOCAL_PROOF_VOLUME = "aethera-local-node-proof";
export const LOCAL_PROOF_LABEL = "aethera.local-node";

/**
 * What the proof's label is the SHA-256 (hex) of: the nonce the install made
 * and its install token. Only who controls the panel's Docker can make the
 * volume, so a match says that the install ran on the panel's machine; the
 * token in it binds the proof to this one install. The label alone opens
 * nothing, and gives neither of the two away.
 */
export function localProofText(nonce: string, token: string): string {
  return `aethera-local-node\n${nonce}\n${token}`;
}

/** CloudNet's node and REST ports and WireGuard's. */
const OWN_PORTS: readonly number[] = [CLOUDNET_NODE_PORT, CLOUDNET_REST_PORT, WIREGUARD_PORT];

/** Why a node on the panel's machine does not get these ports, or null. */
export function localPortsProblem(p: LocalPorts): string | null {
  const [from, to] = p.servicePorts;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return "The services' ports are a range of whole numbers";
  if (from < LOCAL_SERVICE_PORT_MIN || to > 65535) {
    return `The services' ports are from ${LOCAL_SERVICE_PORT_MIN} to 65535`;
  }
  const count = to - from + 1;
  if (count < LOCAL_SERVICE_PORTS_LEAST || count > LOCAL_SERVICE_PORTS_MOST) {
    return `The services get ${LOCAL_SERVICE_PORTS_LEAST} to ${LOCAL_SERVICE_PORTS_MOST} ports`;
  }
  if (OWN_PORTS.some((port) => port >= from && port <= to)) {
    return `The services' ports hold none of ${OWN_PORTS.join(", ")}`;
  }
  const { proxyPort } = p;
  if (!Number.isSafeInteger(proxyPort) || proxyPort < PORT_MIN || proxyPort > 65535 || OWN_PORTS.includes(proxyPort)) {
    return `The proxy's port is one from ${PORT_MIN} to 65535, and none of ${OWN_PORTS.join(", ")}`;
  }
  if (proxyPort >= from && proxyPort <= to) return "The proxy's port is outside the services' ports";
  return null;
}

/** Whether a port of the panel's machine is CloudNet's: no server there may have it. */
export function isCloudnetLocalPort(p: LocalPorts, port: number, protocol: "tcp" | "udp"): boolean {
  if (port >= p.servicePorts[0] && port <= p.servicePorts[1]) return true;
  if (port === WIREGUARD_PORT) return true;
  return protocol === "tcp" && (port === p.proxyPort || port === CLOUDNET_NODE_PORT || port === CLOUDNET_REST_PORT);
}
