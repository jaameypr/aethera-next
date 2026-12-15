import { isIPv4, isIPv6 } from "node:net";
import { fail, list, object, whole } from "./check";
import { CLOUDNET_NODE_ID } from "./cloudnet";

/**
 * A network over several machines (#63): the WireGuard net between its
 * nodes, and CloudNet's cluster on top of it. What the panel may ask of a
 * node for it, and what the node answers.
 *
 * Each network with more than one node has a range of its own, a /24 out of
 * CLUSTER_BLOCKS, and each node one address in it. A node takes no free-form
 * configuration: only its own address, the range, and a list of peers, each
 * a public key, a literal IP address with a port, and one address of the
 * range. The node's root helper makes WireGuard's configuration of it
 * (cloudnet/helper/cluster.ts).
 *
 * Read by the panel, the CloudNet runner and the root helper: each checks
 * with the same rules, and the helper is the one that counts.
 */

/**
 * Every network's range is a /24 in one of these, the first that has one
 * none of the machines uses: many a provider routes all of 10.0.0.0/8.
 */
export const CLUSTER_BLOCKS = ["10.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16"] as const;
export const CLUSTER_PREFIX = 24;
/** Nodes in one cluster, at most: every one of them is a peer of every other. */
export const CLUSTER_NODES_MAX = 16;
export const CLUSTER_PEERS_MAX = CLUSTER_NODES_MAX - 1;
/** The last host number of a range a node can have (255 is the broadcast address). */
export const CLUSTER_HOST_MAX = 254;
/** Networks a machine says it is in or routes to, at most. */
export const USED_RANGES_MAX = 128;
/**
 * The TCP ports a service may listen on and be reached at from the network's
 * other nodes. CloudNet's own start port for servers is the first, and it
 * counts upwards. A node's root-owned config can name others.
 */
export const SERVICE_PORTS: readonly [number, number] = [44955, 65535];
/** A larger net than the largest private one is a default route, or one half of it, as some VPNs write theirs. */
const USED_PREFIX_MIN = 8;

/** A Curve25519 key in base64: 32 bytes, so the last character holds four bits. */
export const WIREGUARD_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
/** CloudNet's cluster id. */
export const CLUSTER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/;

function toNumber(address: string): number {
  return address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
}

function toAddress(n: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");
}

/** The first and last address of `a.b.c.d/n`, as numbers; null for anything else. */
function span(cidr: string): { first: number; last: number; prefix: number } | null {
  const [address, bits, more] = cidr.split("/");
  if (more !== undefined || bits === undefined || !/^\d{1,2}$/.test(bits) || !IPV4.test(address)) return null;
  const prefix = Number(bits);
  if (prefix > 32) return null;
  const size = 2 ** (32 - prefix);
  const first = Math.floor(toNumber(address) / size) * size;
  return { first, last: first + size - 1, prefix };
}

/** `a.b.c.d/n` of an address and its prefix, with the host part cut off; null if it is none. */
export function networkOf(address: string, prefix: number): string | null {
  const s = span(`${address}/${prefix}`);
  return s ? `${toAddress(s.first)}/${s.prefix}` : null;
}

export function isIpv4(value: unknown): value is string {
  return typeof value === "string" && IPV4.test(value) && isIPv4(value);
}

const inBlocks = (s: { first: number; last: number }) =>
  CLUSTER_BLOCKS.some((one) => {
    const block = span(one)!;
    return s.first >= block.first && s.last <= block.last;
  });

/** Whether `value` is a range a network may have: a /24 in one of CLUSTER_BLOCKS, written by its first address. */
export function isClusterRange(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const s = span(value);
  return s !== null && s.prefix === CLUSTER_PREFIX && inBlocks(s) && value === `${toAddress(s.first)}/24`;
}

/** Whether `value` can be a node's address in some network's range. */
export function isClusterAddress(value: unknown): value is string {
  return isIpv4(value) && inBlocks(span(`${value}/32`)!);
}

/** The address of host `n` (1 to 254) in `range`. */
export function clusterAddress(range: string, n: number): string {
  const s = isClusterRange(range) ? span(range) : null;
  if (!s || !Number.isSafeInteger(n) || n < 1 || n > CLUSTER_HOST_MAX) fail("Not an address of a network's range");
  return toAddress(s.first + n);
}

/** Whether `address` is one a node of `range` may have (not its first, not its last). */
export function inRange(address: string, range: string): boolean {
  const s = span(range);
  if (!s || !isIpv4(address)) return false;
  const n = toNumber(address);
  return n > s.first && n < s.last;
}

/**
 * Whether the range `range` shares an address with what a machine uses
 * already (`used`: the networks it is in or has a route to, and addresses it
 * talks to). However large that net is: the cluster's /24 would be the
 * closer route, and take what goes to those addresses. Only a default route
 * does not count, as it is no net of anyone's.
 */
export function rangeTaken(range: string, used: readonly string[]): boolean {
  const s = span(range);
  if (!s) return true;
  return used.some((one) => {
    const u = span(one);
    return u !== null && u.prefix >= USED_PREFIX_MIN && u.first <= s.last && u.last >= s.first;
  });
}

/** Those of `used` that can be in the way of a cluster's range, the largest net first. */
export function usedOfBlocks(used: readonly string[]): string[] {
  const prefix = (one: string) => Number(one.split("/")[1]);
  return used.filter((one) => CLUSTER_BLOCKS.some((block) => rangeTaken(block, [one]))).sort((a, b) => prefix(a) - prefix(b));
}

/** The ranges of `block` that share no address with any of `used` (rangeTaken). */
export function freeRanges(block: string, used: readonly string[]): string[] {
  const { first, last } = span(block)!;
  const taken = new Uint8Array((last - first + 1) / 256);
  const indexOf = (n: number) => Math.max(0, Math.floor((n - first) / 256));
  for (const one of used) {
    const u = span(one);
    if (u !== null && u.prefix >= USED_PREFIX_MIN && u.last >= first) taken.fill(1, indexOf(u.first), indexOf(u.last) + 1);
  }
  return [...taken].flatMap((is, i) => (is ? [] : [`${toAddress(first + i * 256)}/24`]));
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

const within = (n: number, cidr: string) => {
  const s = span(cidr)!;
  return n >= s.first && n <= s.last;
};
/** Never another machine's: this network, loopback, link-local, multicast, reserved and broadcast. */
const NO_ENDPOINT = ["0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "240.0.0.0/4"];

/**
 * An IP address in its one plain form (IPv6 short and in lower case), if it
 * can be another machine's: no name, no zone, none of loopback, link-local,
 * multicast or the unspecified one, no IPv4 inside an IPv6. A private one
 * is fine: two machines may share a provider's private net. Null otherwise.
 */
export function endpointHost(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 45) return null;
  if (IPV4.test(value)) return NO_ENDPOINT.some((one) => within(toNumber(value), one)) ? null : value;
  if (!isIPv6(value) || value.includes("%") || value.includes(".")) return null;
  let plain: string;
  try {
    plain = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const first = plain.startsWith(":") ? 0 : parseInt(plain.split(":")[0], 16);
  // ::, ::1 and the mapped and translated forms all start with zeros.
  if (first === 0 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return null;
  return plain;
}

// ---------------------------------------------------------------------------
// What a node is asked
// ---------------------------------------------------------------------------

export interface WireguardPeer {
  publicKey: string;
  /** Where the peer is reached: a literal address (endpointHost) and its WireGuard port. */
  host: string;
  port: number;
  /** The one address of the range the peer sends from and is sent to (AllowedIPs, a /32). */
  address: string;
}

export interface WireguardSpec {
  /** This node's own address in the range. */
  address: string;
  range: string;
  peers: WireguardPeer[];
}

function key(value: unknown): string {
  if (typeof value !== "string" || !WIREGUARD_KEY.test(value)) fail("Not a WireGuard public key");
  return value;
}

function memberAddress(value: unknown, range: string): string {
  if (!isIpv4(value) || !inRange(value, range)) fail("Not an address of the network's range");
  return value;
}

function distinct(values: readonly string[], what: string): void {
  if (new Set(values).size !== values.length) fail(`${what} is named twice`);
}

function peer(value: unknown, range: string): WireguardPeer {
  const o = object(value, ["publicKey", "host", "port", "address"]);
  const host = endpointHost(o.host);
  // Only its plain form: the helper compares endpoints as text.
  if (host === null || host !== o.host) fail("Not an address a peer is reached at");
  if (inRange(host, range)) {
    fail("A peer is not reached at an address of the network's own range");
  }
  return {
    publicKey: key(o.publicKey),
    host,
    port: whole(o.port, 1, 65535, "a port"),
    address: memberAddress(o.address, range),
  };
}

/** The peers of a node: nothing but these fields, each peer with one address of the range, and no more. */
export function parseWireguardSpec(value: unknown): WireguardSpec {
  const o = object(value, ["address", "range", "peers"]);
  if (!isClusterRange(o.range)) fail(`Not a range of a network: a /24 in ${CLUSTER_BLOCKS.join(" or ")}`);
  const range = o.range;
  const address = memberAddress(o.address, range);
  const peers = list(o.peers, CLUSTER_PEERS_MAX, "peers").map((one) => peer(one, range));
  distinct([address, ...peers.map((p) => p.address)], "An address");
  distinct(peers.map((p) => p.publicKey), "A public key");
  return { address, range, peers };
}

/** A peer by who it is: its key and its address in the range. */
export type PeerName = Pick<WireguardPeer, "publicKey" | "address">;

/** The peers that stay when all others go: no endpoint, as none of them is let in by it. */
export function parsePeerNames(value: unknown): PeerName[] {
  return list(value, CLUSTER_PEERS_MAX, "peers").map((one): PeerName => {
    const o = object(one, ["publicKey", "address"]);
    if (!isClusterAddress(o.address)) fail("Not an address of a network's range");
    return { publicKey: key(o.publicKey), address: o.address };
  });
}

/** Another node of CloudNet's cluster: its uniqueId, and its address in the range. */
export interface ClusterMember {
  id: string;
  address: string;
}

/** CloudNet's cluster as one node has it in its config. */
export interface ClusterConfigSpec {
  clusterId: string;
  /** This node's uniqueId. */
  self: string;
  nodes: ClusterMember[];
  /** Whether CloudNet is restarted at once; without, the config counts from its next start on. */
  restart: boolean;
}

function nodeId(value: unknown): string {
  if (typeof value !== "string" || !CLOUDNET_NODE_ID.test(value)) fail("Not the id of a CloudNet node");
  return value;
}

function members(value: unknown, self: string | null): ClusterMember[] {
  const nodes = list(value, CLUSTER_PEERS_MAX, "nodes").map((one): ClusterMember => {
    const m = object(one, ["id", "address"]);
    if (!isClusterAddress(m.address)) fail("Not an address of a network's range");
    return { id: nodeId(m.id), address: m.address };
  });
  distinct(
    [...(self === null ? [] : [self]), ...nodes.map((n) => n.id)].map((id) => id.toLowerCase()),
    "A node",
  );
  distinct(nodes.map((n) => n.address), "An address");
  return nodes;
}

export function parseClusterConfigSpec(value: unknown): ClusterConfigSpec {
  const o = object(value, ["clusterId", "self", "nodes", "restart"]);
  if (typeof o.clusterId !== "string" || !CLUSTER_ID.test(o.clusterId)) fail("Not a cluster id");
  if (typeof o.restart !== "boolean") fail("Not whether CloudNet restarts");
  const self = nodeId(o.self);
  return { clusterId: o.clusterId, self, nodes: members(o.nodes, self), restart: o.restart };
}

// ---------------------------------------------------------------------------
// What a node answers
// ---------------------------------------------------------------------------

export interface PeerStatus extends WireguardPeer {
  /** Seconds since the last handshake with it; null for none yet. Live ones are under 180. */
  handshakeSeconds: number | null;
}

export const CLOUDNET_UNIT_STATES = ["active", "inactive", "failed", "changing"] as const;
export type CloudnetUnitState = (typeof CLOUDNET_UNIT_STATES)[number];

export interface ClusterStatus {
  /** The node's WireGuard key, made on the node; the private one never leaves it. */
  publicKey: string;
  /** CloudNet's systemd unit. */
  cloudnet: CloudnetUnitState;
  wireguard: { address: string; range: string; up: boolean; peers: PeerStatus[] } | null;
  /** What CloudNet's config is set to at each start: alone on 127.0.0.1, or a cluster's node. Never its cluster id. */
  config: { mode: "local" } | { mode: "cluster"; self: string; nodes: ClusterMember[] };
  /** The networks the machine is in or routes to, without the cluster's own. */
  used: string[];
}

/** A handshake is not older than a year; more is a clock that jumped. */
const HANDSHAKE_MAX_SECONDS = 366 * 24 * 3600;

export function parseClusterStatus(value: unknown): ClusterStatus {
  const o = object(value, ["publicKey", "cloudnet", "wireguard", "config", "used"]);
  if (!(CLOUDNET_UNIT_STATES as readonly unknown[]).includes(o.cloudnet)) fail("Not a state of CloudNet's unit");
  let wireguard: ClusterStatus["wireguard"] = null;
  if (o.wireguard !== null) {
    const w = object(o.wireguard, ["address", "range", "up", "peers"]);
    if (typeof w.up !== "boolean") fail("Not whether WireGuard is up");
    const raw = list(w.peers, CLUSTER_PEERS_MAX, "peers").map((one) =>
      object(one, ["publicKey", "host", "port", "address", "handshakeSeconds"]),
    );
    const spec = parseWireguardSpec({
      address: w.address,
      range: w.range,
      peers: raw.map(({ publicKey, host, port, address }) => ({ publicKey, host, port, address })),
    });
    wireguard = {
      address: spec.address,
      range: spec.range,
      up: w.up,
      peers: spec.peers.map((p, i) => ({
        ...p,
        handshakeSeconds:
          raw[i].handshakeSeconds === null ? null : whole(raw[i].handshakeSeconds, 0, HANDSHAKE_MAX_SECONDS, "an age"),
      })),
    };
  }
  const c = object(o.config, ["mode"], ["self", "nodes"]);
  let config: ClusterStatus["config"];
  if (c.mode === "local") {
    object(o.config, ["mode"]);
    config = { mode: "local" };
  } else if (c.mode === "cluster") {
    object(o.config, ["mode", "self", "nodes"]);
    const self = nodeId(c.self);
    config = { mode: "cluster", self, nodes: members(c.nodes, self) };
  } else {
    fail("Not a mode of CloudNet's config");
  }
  const used = list(o.used, USED_RANGES_MAX, "networks").map((one) => {
    if (typeof one !== "string" || span(one) === null) fail("Not a network");
    return one;
  });
  return { publicKey: key(o.publicKey), cloudnet: o.cloudnet as CloudnetUnitState, wireguard, config, used };
}

/** What `cloudnet.clusterConfig` answers: CloudNet restarts with it, or takes it at its next start. */
export function parseClusterConfigAnswer(value: unknown): { state: "restarting" | "saved" } {
  const o = object(value, ["state"]);
  if (o.state !== "restarting" && o.state !== "saved") fail("Not a state of CloudNet's config");
  return { state: o.state };
}

/** What `cloudnet.stop` answers: CloudNet stops, and does not start with the machine any more. */
export function parseStoppingAnswer(value: unknown): { state: "stopping" } {
  const o = object(value, ["state"]);
  if (o.state !== "stopping") fail("Not a stop state");
  return { state: "stopping" };
}

/**
 * The peers of a node as the order `cloudnet.wireguard` takes them: all of
 * them (a spec), none and no WireGuard any more (null), or of those it has
 * only the ones in `keep`, which lets nobody in.
 */
export function parseWireguardOrder(value: unknown): WireguardSpec | { keep: PeerName[] } | null {
  if (value && typeof value === "object" && "off" in value) {
    if (object(value, ["off"]).off !== true) fail("Not whether WireGuard goes off");
    return null;
  }
  if (value && typeof value === "object" && "keep" in value) return { keep: parsePeerNames(object(value, ["keep"]).keep) };
  return parseWireguardSpec(value);
}

/** CloudNet's config, as the order `cloudnet.clusterConfig` takes it; null: alone on 127.0.0.1 again, with a restart. */
export function parseClusterConfigOrder(value: unknown): ClusterConfigSpec | null {
  if (value && typeof value === "object" && "local" in value) {
    if (object(value, ["local"]).local !== true) fail("Not whether CloudNet runs alone");
    return null;
  }
  return parseClusterConfigSpec(value);
}
