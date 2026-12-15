import { lstat, readFile } from "node:fs/promises";
import os from "node:os";
import { endpointHost, isIpv4, networkOf, USED_RANGES_MAX, WIREGUARD_KEY, type CloudnetUnitState } from "../../protocol/cluster";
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
const FALLBACK_METRIC = "4294967294";
/** Marks the rules of a peer's endpoint, and of its address in the cluster (`ufw status` shows it). */
const ENDPOINT_COMMENT = "aethera-wireguard";
const PEER_COMMENT = "aethera-cluster";

/**
 * A firewall rule of a peer: `endpoint`, WireGuard's port for one source
 * address; `peer`, anything from one address of the cluster to this node's,
 * on the WireGuard interface alone.
 */
export type PeerRule =
  | { kind: "endpoint"; host: string; port: number }
  | { kind: "peer"; address: string; own: string };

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
  /** Sends nothing for `range` anywhere else while the interface is gone; off takes that away again. */
  fallbackRoute(range: string, on: boolean): Promise<void>;
  allow(rule: PeerRule): Promise<void>;
  unallow(rule: PeerRule): Promise<void>;
  /** Unix seconds of each peer's last handshake, by public key; 0 for none. */
  handshakes(): Promise<Map<string, number>>;
  /** The networks the machine is in or routes to, without the interface's own. */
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
  return ["in", "on", WIREGUARD_INTERFACE, "from", address(rule.address), "to", address(rule.own)];
}

/**
 * The networks /proc/net/route lists, without the default route and those of
 * the interface `own`; a route without an interface ("*", one that is
 * unreachable) is the helper's own fallback.
 */
export function routedNetworks(text: string, own: string): string[] {
  const little = (hex: string) =>
    /^[0-9A-F]{8}$/i.test(hex) ? [3, 2, 1, 0].map((i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16)) : null;
  const found: string[] = [];
  for (const line of text.split("\n").slice(1)) {
    const [iface, destination, , , , , , mask] = line.trim().split(/\s+/);
    if (!iface || !destination || !mask || iface === own || iface === "*") continue;
    const to = little(destination);
    const bits = little(mask);
    if (!to || !bits) continue;
    const prefix = bits.reduce((sum, part) => sum + part.toString(2).replace(/0/g, "").length, 0);
    const network = prefix === 0 ? null : networkOf(to.join("."), prefix);
    if (network) found.push(network);
  }
  return found;
}

export function realWireguardSystem(): WireguardSystem {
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
      const found = new Set<string>();
      for (const [name, entries] of Object.entries(os.networkInterfaces())) {
        if (name === WIREGUARD_INTERFACE || name === "lo") continue;
        for (const one of entries ?? []) {
          const prefix = one.family === "IPv4" ? Number(one.cidr?.split("/")[1] ?? 32) : NaN;
          const network = Number.isNaN(prefix) ? null : networkOf(one.address, prefix);
          if (network) found.add(network);
        }
      }
      const routes = await readFile("/proc/net/route", "utf-8").catch(() => "");
      for (const network of routedNetworks(routes, WIREGUARD_INTERFACE)) found.add(network);
      return [...found].slice(0, USED_RANGES_MAX);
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
