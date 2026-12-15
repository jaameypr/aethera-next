/** How Docker says that a port could not be published because it is in use. */
const IN_USE = [
  // Another container has it.
  /port is already allocated/i,
  // A program of the host has it.
  /address already in use/i,
  // The same, as Windows says it (Docker Desktop).
  /only one usage of each socket address/i,
];

/** Whether Docker's error text says a port it was to publish is in use. */
export function saysPortInUse(text: string): boolean {
  return IN_USE.some((pattern) => pattern.test(text));
}

/**
 * What a server's stored container status is when its container could not
 * start because its port is in use: the page shows its own text for it.
 */
export const PORT_IN_USE_STATUS = "Port already in use";

/** The code of a refused start of a server one of whose ports another server of its host reserves. */
export const PORT_RESERVED = "PORT_RESERVED";

/** The code of a refused start of a server whose RCON port another server reserves, when its host has no free one for it. */
export const RCON_PORT_NONE_FREE = "RCON_PORT_NONE_FREE";

/** What is stored of a server whose start ended that way: the page shows its own text for it. */
export const RCON_PORT_NONE_FREE_STATUS = "No free RCON port";

/** What a port of the host is published over. The same number over TCP and over UDP are two ports. */
export type PortProtocol = "tcp" | "udp";

/** A port of the host that a server's container publishes. */
export interface PublishedPort {
  port: number;
  protocol: PortProtocol;
}

/** What decides the ports a server's container publishes. */
export interface PortSettings {
  /** The game port. */
  port: number;
  rconPort?: number | null;
  /** Reached by name through its host's router: the router has the players' port, the server publishes no game port. */
  routed: boolean;
}

/**
 * The ports a server's container publishes on its host: its game port over
 * TCP, unless it is reached by name, and its RCON port over TCP when it has
 * one. The deploy publishes these and nothing else, and they are what the
 * panel checks and reserves for the server: a port it publishes is never one
 * it did not reserve. A port the server would gain (an exception over UDP)
 * is added here, and is checked and reserved with the rest.
 */
export function publishedPorts(settings: PortSettings): PublishedPort[] {
  const ports: PublishedPort[] = [];
  const add = (port: number, protocol: PortProtocol) => {
    if (!ports.some((p) => p.port === port && p.protocol === protocol)) ports.push({ port, protocol });
  };
  if (!settings.routed) add(settings.port, "tcp");
  if (settings.rconPort) add(settings.rconPort, "tcp");
  return ports;
}

/**
 * A port of a host as one text, `<host>:<port>/<protocol>` ("local" for the
 * panel's machine): what a server reserves. The database keeps each one to a
 * single server (the unique index on the servers' `portKeys`).
 */
export function portKey(host: string, port: PublishedPort): string {
  return `${host}:${port.port}/${port.protocol}`;
}
