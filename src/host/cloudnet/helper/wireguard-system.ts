import { lstat, readFile, writeFile } from "node:fs/promises";
import { isIPv6 } from "node:net";
import os from "node:os";
import { PORT_MIN } from "../../protocol/cloudnet";
import { endpointHost, isIpv4, networkOf, WIREGUARD_KEY, type CloudnetUnitState } from "../../protocol/cluster";
import { run, SYSTEMCTL, UFW } from "./system";

/**
 * What the root helper does to the machine for a cluster (#63): one
 * WireGuard interface, the firewall rules of its peers, and CloudNet's unit.
 * As in system.ts (whose `run` starts each program): absolute paths, a fixed
 * argv whose variable parts are addresses checked here once more, no shell.
 *
 * `wg` and `ip` are called directly, never `wg-quick`: its configuration
 * knows PostUp and the like, commands run as root. `wg syncconf` takes keys,
 * endpoints and addresses, and no command.
 */

/** The one interface of a node's cluster. */
export const WIREGUARD_INTERFACE = "aethera0";
export const WG = "/usr/bin/wg";
export const IP = "/usr/bin/ip";
const CLOUDNET_UNIT = "cloudnet.service";
/** WireGuard's own, over a path of 1500. */
const MTU = "1420";
/** The route that catches the range while the interface is gone: the last choice there is. */
export const FALLBACK_METRIC = "4294967294";
/** Marks the rules of a peer's endpoint, and of its address in the cluster (`ufw status` shows it). */
export const ENDPOINT_COMMENT = "aethera-wireguard";
export const PEER_COMMENT = "aethera-cluster";
/** Ports in one rule: the kernel's multiport match takes 15, and counts a range as two. */
export const RULE_PORTS_MAX = 15;

/**
 * A firewall rule of a peer: `endpoint`, WireGuard's port for one source
 * address; `peer`, from one address of the cluster to this node's, over TCP,
 * to the ports named and on the WireGuard interface alone. `ports` is how
 * ufw takes several: ports and ranges, with commas (cluster.ts makes it of
 * root's own config).
 */
export type PeerRule =
  | { kind: "endpoint"; host: string; port: number }
  | { kind: "peer"; address: string; own: string; ports: string };

export interface WireguardSystem {
  linkExists(): Promise<boolean>;
  /** The addresses of the interface, while it is up. */
  interfaceAddresses(): string[];
  linkAdd(): Promise<void>;
  linkDelete(): Promise<void>;
  /** Gives the interface the whole configuration in `file`, in one step: peers it does not name are gone. */
  syncConfig(file: string): Promise<void>;
  /** `address` is this node's, with the range's prefix. */
  setAddress(address: string): Promise<void>;
  linkUp(): Promise<void>;
  /** Has the kernel give a connection that gets no answer up after some two minutes (CONNECTION_TRIES). */
  giveUpSooner(): Promise<void>;
  /** Sends nothing for `range` anywhere else while the interface is gone; off takes that away again. */
  fallbackRoute(range: string, on: boolean): Promise<void>;
  allow(rule: PeerRule): Promise<void>;
  unallow(rule: PeerRule): Promise<void>;
  /** Unix seconds of each peer's last handshake, by public key; 0 for none. */
  handshakes(): Promise<Map<string, number>>;
  /**
   * All the machine uses, without the interface's own: the networks it is in
   * or routes to, and as /32 each address it is known to talk to (usedBy).
   * Throws when it cannot tell.
   */
  usedNetworks(): Promise<string[]>;
  cloudnetState(): Promise<CloudnetUnitState>;
  /** Stops CloudNet, now and at every boot; not waited for. */
  stopCloudnet(): Promise<void>;
}

function address(value: string): string {
  if (!isIpv4(value)) throw new Error("Not an address");
  return value;
}

function ruleArgs(rule: PeerRule): string[] {
  if (rule.kind === "endpoint") {
    if (endpointHost(rule.host) !== rule.host) throw new Error("Not an endpoint's address");
    if (!Number.isSafeInteger(rule.port) || rule.port < 1 || rule.port > 65535) throw new Error("Not a port");
    return ["proto", "udp", "from", rule.host, "to", "any", "port", String(rule.port)];
  }
  const to = ["to", address(rule.own), "port", portList(rule.ports)];
  return ["in", "on", WIREGUARD_INTERFACE, "proto", "tcp", "from", address(rule.address), ...to];
}

/** Ports and ranges as one ufw rule takes them: 15 at most, a range as two, and none below 1024. */
function portList(ports: string): string {
  if (!/^\d{1,5}(:\d{1,5})?(,\d{1,5}(:\d{1,5})?)*$/.test(ports)) throw new Error("Not a list of ports");
  let count = 0;
  for (const one of ports.split(",")) {
    const [from, to = from] = one.split(":").map(Number);
    count += one.includes(":") ? 2 : 1;
    if (from < PORT_MIN || to > 65535 || to < from) throw new Error("Not a port a peer may reach");
  }
  if (count > RULE_PORTS_MAX) throw new Error("More ports than one rule takes");
  return ports;
}

/**
 * How often the kernel sends again what gets no answer before it gives the
 * connection up: 15 by default, which takes it a quarter of an hour. As long
 * as that, every CloudNet connected to a machine that was lost stands still
 * and starts no services. 8 is the least RFC 1122 wants, 100 s; a line that
 * is back by then goes on as if nothing had been. It holds for the whole
 * machine, until its next start unless the cluster sets it again.
 */
const CONNECTION_TRIES = 8;
const CONNECTION_TRIES_FILE = "/proc/sys/net/ipv4/tcp_retries2";

/** Of every table: what a VPN or a provider's script routes by a rule of its own is in none that /proc shows. */
const ROUTES_OF_ALL = ["-json", "-4", "route", "show", "table", "all"];
/** Each of Docker's networks has four routes of some 150 bytes, and a machine can have hundreds. */
const ROUTES_MAX_BYTES = 4 * 1024 * 1024;
const NEIGHBOURS = "/proc/net/arp";
/** What programs ask, and what systemd-resolved asks behind its own 127.0.0.53. */
const RESOLVERS = ["/etc/resolv.conf", "/run/systemd/resolve/resolv.conf"];
/** A neighbour that answered, or that was set by hand; not one that was only asked for. */
const ARP_KNOWN = 0x2 | 0x4;

/** The lines of a table of the kernel's, without its heading; a text without that heading is not one. */
function rows(text: string, file: string, heading: string): string[][] {
  const [first, ...lines] = text.split("\n");
  if (!first.startsWith(heading)) throw new Error(`${file} is not the kernel's table`);
  return lines.filter((line) => line.trim() !== "").map((line) => line.trim().split(/\s+/));
}

/**
 * The networks of the machine's routes, as `ip -json route` lists them,
 * without those of the interface `own` and the helper's fallback route, and
 * the gateways of every route, the default one's too, as a /32. The default
 * route itself is no network.
 */
export function routedNetworks(text: string, own: string): string[] {
  let routes: unknown;
  try {
    routes = JSON.parse(text);
  } catch {
    routes = null;
  }
  if (!Array.isArray(routes)) throw new Error("The machine's routes are not a list");
  const found: string[] = [];
  for (const { type, dst, dev, metric, gateway, via, nexthops } of routes.map((one) => Object(one) as Record<string, unknown>)) {
    if (dev === own || (type === "unreachable" && String(metric) === FALLBACK_METRIC)) continue;
    if (dst !== "default") {
      // One address has no prefix there.
      const [at, bits = "32"] = String(dst).split("/");
      const network = /^\d{1,2}$/.test(bits) ? networkOf(at, Number(bits)) : null;
      if (network === null) throw new Error("The machine has a route to no network");
      found.push(network);
    }
    const hops = Array.isArray(nexthops) ? nexthops.map((one) => Object(one) as Record<string, unknown>) : [];
    for (const hop of [gateway, Object(via).host, ...hops.flatMap((one) => [one.gateway, Object(one.via).host])]) {
      if (isIpv4(hop)) found.push(`${hop}/32`);
    }
  }
  return found;
}

/** The IPv4 neighbours /proc/net/arp lists, each as a /32, without those of the interface `own`. */
export function neighbours(text: string, own: string): string[] {
  return rows(text, NEIGHBOURS, "IP address").flatMap((line) => {
    const [at, flags] = [line[0], Number(line[2])];
    if (!isIpv4(at) || !Number.isInteger(flags)) throw new Error(`${NEIGHBOURS} has a line that is no neighbour`);
    return line[line.length - 1] === own || (flags & ARP_KNOWN) === 0 ? [] : [`${at}/32`];
  });
}

/** The IPv4 name servers of a resolv.conf, each as a /32. */
export function resolvers(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const at = /^\s*nameserver\s+(\S+)/.exec(line)?.[1];
    if (at === undefined || isIPv6(at.split("%")[0])) return [];
    // An address in a form this does not read could be one in the range.
    if (!isIpv4(at)) throw new Error("A resolv.conf has a name server that is no plain address");
    return [`${at}/32`];
  });
}

/** Where a machine says what it uses; the real one but in tests. */
export interface Machine {
  interfaces(): NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  routes(): Promise<string>;
  read(file: string): Promise<string>;
  write(file: string, text: string): Promise<void>;
}
const THIS_MACHINE: Machine = {
  interfaces: () => os.networkInterfaces(),
  routes: () => run(IP, ROUTES_OF_ALL, { maxBytes: ROUTES_MAX_BYTES }),
  read: (file) => readFile(file, "utf-8"),
  write: (file, text) => writeFile(file, text),
};

/**
 * All of IPv4 the machine uses: the networks of its interfaces and routes,
 * and as /32 each address that may lie in none of those, as only the default
 * route leads to it: its own addresses, its gateways, its name servers and
 * its neighbours. Whole, never cut. What
 * cannot be read is not taken for empty: this throws. Only a resolv.conf
 * may be missing.
 */
export async function usedBy(machine: Machine, own: string): Promise<string[]> {
  const found = new Set<string>();
  const add = (more: string[]) => more.forEach((one) => found.add(one));
  for (const [name, entries] of Object.entries(machine.interfaces())) {
    if (name === own) continue;
    for (const one of entries ?? []) {
      if (one.family !== "IPv4") continue;
      add([`${one.address}/32`]);
      const network = networkOf(one.address, Number(one.cidr?.split("/")[1] ?? 32));
      if (network) add([network]);
    }
  }
  add(routedNetworks(await machine.routes(), own));
  add(neighbours(await machine.read(NEIGHBOURS), own));
  for (const file of RESOLVERS) {
    const text = await machine.read(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "";
      throw err;
    });
    add(resolvers(text));
  }
  return [...found];
}

export function realWireguardSystem(machine: Machine = THIS_MACHINE): WireguardSystem {
  return {
    async linkExists() {
      return lstat(`/sys/class/net/${WIREGUARD_INTERFACE}`).then(
        () => true,
        () => false,
      );
    },
    interfaceAddresses() {
      const found = os.networkInterfaces()[WIREGUARD_INTERFACE] ?? [];
      return found.filter((one) => one.family === "IPv4").map((one) => one.address);
    },
    async linkAdd() {
      await run(IP, ["link", "add", "dev", WIREGUARD_INTERFACE, "type", "wireguard"]);
    },
    async linkDelete() {
      await run(IP, ["link", "delete", "dev", WIREGUARD_INTERFACE]);
    },
    async syncConfig(file) {
      await run(WG, ["syncconf", WIREGUARD_INTERFACE, file]);
    },
    async setAddress(own) {
      await run(IP, ["address", "replace", `${address(own)}/24`, "dev", WIREGUARD_INTERFACE]);
    },
    async linkUp() {
      await run(IP, ["link", "set", "dev", WIREGUARD_INTERFACE, "mtu", MTU, "up"]);
    },
    async giveUpSooner() {
      const tries = Number(await machine.read(CONNECTION_TRIES_FILE));
      if (tries > CONNECTION_TRIES) await machine.write(CONNECTION_TRIES_FILE, String(CONNECTION_TRIES));
    },
    async fallbackRoute(range, on) {
      const network = networkOf(range.split("/")[0], 24);
      if (network !== range) throw new Error("Not a range");
      await run(IP, ["route", on ? "replace" : "delete", "unreachable", network, "metric", FALLBACK_METRIC]);
    },
    async allow(rule) {
      const comment = rule.kind === "endpoint" ? ENDPOINT_COMMENT : PEER_COMMENT;
      await run(UFW, ["allow", ...ruleArgs(rule), "comment", comment]);
    },
    async unallow(rule) {
      // Of a rule that is not there ufw says so and exits 0.
      await run(UFW, ["delete", "allow", ...ruleArgs(rule)]);
    },
    async handshakes() {
      // Never `wg show … dump`: its first line holds the private key.
      const text = await run(WG, ["show", WIREGUARD_INTERFACE, "latest-handshakes"]);
      const found = new Map<string, number>();
      for (const line of text.split("\n")) {
        const [key, at] = line.trim().split(/\s+/);
        if (WIREGUARD_KEY.test(key ?? "") && /^\d{1,12}$/.test(at ?? "")) found.set(key, Number(at));
      }
      return found;
    },
    async usedNetworks() {
      return usedBy(machine, WIREGUARD_INTERFACE);
    },
    async cloudnetState() {
      const said = (await run(SYSTEMCTL, ["show", "-p", "ActiveState", "--value", CLOUDNET_UNIT])).trim();
      return said === "active" || said === "inactive" || said === "failed" ? said : "changing";
    },
    async stopCloudnet() {
      await run(SYSTEMCTL, ["disable", "--now", "--no-block", CLOUDNET_UNIT]);
    },
  };
}
