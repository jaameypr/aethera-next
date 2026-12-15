import { isServerContainer } from "../guard";
import { RCON_PORT_DEFAULT } from "../rules/firewall";
import { ROUTER_NAME } from "../rules/routing";

/** A port the node's firewall lets in: an entry of ports.json. */
export interface FirewallPort {
  port: number;
  proto: "tcp" | "udp";
}

/** A container as the firewall's list sees it: its labels, its environment and the ports it publishes. */
export interface FirewallContainer {
  name: string;
  labels: Record<string, string>;
  env: string[];
  /** Its HostConfig.PortBindings, one entry each. */
  bindings: { containerPort: number; proto: string; hostIp: string; hostPort: string }[];
  /** Whether it runs now (running or paused): only then does Docker hold its ports. */
  running: boolean;
}

/** The port a server's game listens on in its container when SERVER_PORT sets none. */
const GAME_PORT_DEFAULT = 25565;

/** A port from 1 to 65535, written in digits; null for anything else. */
function portOf(text: string | undefined): number | null {
  if (text === undefined || !/^[0-9]{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/** The value of a variable of a container's environment; the last one counts, as for Docker. */
function envValue(env: string[], name: string): string | undefined {
  let value: string | undefined;
  for (const line of env) {
    if (line.startsWith(`${name}=`)) value = line.slice(name.length + 1);
  }
  return value;
}

/** An address only the machine itself reaches. */
function isLoopback(hostIp: string): boolean {
  const ip = hostIp.toLowerCase();
  return ip.startsWith("127.") || ip === "::1" || ip.startsWith("::ffff:127.");
}

function isRouter(container: FirewallContainer): boolean {
  return container.labels["aethera.type"] === "router" && container.name === ROUTER_NAME;
}

/**
 * The ports Aethera's servers and its router publish on the host, each once,
 * tcp first, then by port: what the node's firewall lets in. A server's
 * RCON (TCP, RCON_PORT or 25575) is left out unless the game listens on that
 * port too, and so is a port bound to loopback or one Docker picks itself.
 */
export function firewallPorts(containers: FirewallContainer[]): FirewallPort[] {
  const found = new Map<string, FirewallPort>();
  for (const container of containers) {
    const isServer = isServerContainer(container.labels);
    if (!isServer && !isRouter(container)) continue;
    const game = portOf(envValue(container.env, "SERVER_PORT")) ?? GAME_PORT_DEFAULT;
    const rcon = portOf(envValue(container.env, "RCON_PORT")) ?? RCON_PORT_DEFAULT;
    for (const binding of container.bindings) {
      const proto = binding.proto;
      if (proto !== "tcp" && proto !== "udp") continue;
      const port = portOf(binding.hostPort);
      if (port === null || isLoopback(binding.hostIp)) continue;
      if (isServer && proto === "tcp" && binding.containerPort === rcon && rcon !== game) continue;
      found.set(`${proto}/${port}`, { port, proto });
    }
  }
  return [...found.values()].sort((a, b) => (a.proto === b.proto ? a.port - b.port : a.proto === "tcp" ? -1 : 1));
}

/**
 * What ports.json holds: the list (ports), and the ports of the list whose
 * container runs now (running). The sync lets the list in through Docker's
 * DNAT (FORWARD), and only the running ones over IPv6 through INPUT, where
 * Docker's userland proxy holds them while their container runs.
 */
export interface FirewallList {
  ports: FirewallPort[];
  running: FirewallPort[];
}

/** The list for the containers, and its ports whose container runs. */
export function firewallList(containers: FirewallContainer[]): FirewallList {
  return { ports: firewallPorts(containers), running: firewallPorts(containers.filter((container) => container.running)) };
}

/** The text of ports.json for the list. */
export function portsFileText(list: FirewallList): string {
  return JSON.stringify({ ports: list.ports, running: list.running });
}
