import { describe, it, expect } from "vitest";
import {
  CLUSTER_NODES_MAX,
  clusterAddress,
  freeRanges,
  endpointHost,
  isClusterAddress,
  isClusterRange,
  networkOf,
  parseClusterConfigOrder,
  parseClusterConfigSpec,
  parseClusterStatus,
  parseWireguardOrder,
  parseWireguardSpec,
  rangeTaken,
  usedOfBlocks,
} from "@/host/protocol/cluster";
import { ProtocolError } from "@/host/protocol/check";

// The WireGuard net between the nodes of one network (#63): what the panel
// may ask of a node. The same checks hold in the root helper, where they
// are the boundary: no free-form text, and never more than one address of
// the network's own range for a peer.

const KEY = (n: number) => `${String.fromCharCode(65 + n).repeat(42)}A=`;
const RANGE = "10.80.3.0/24";
const peer = (n: number, more: object = {}) => ({ publicKey: KEY(n), host: `203.0.113.${n}`, port: 51820, address: `10.80.3.${n}`, ...more });
const spec = (more: object = {}) => ({ address: "10.80.3.1", range: RANGE, peers: [peer(2)], ...more });

describe("a network's range", () => {
  it("is a /24 of one of the blocks, written by its first address", () => {
    for (const range of ["10.64.0.0/24", "10.80.3.0/24", "10.127.255.0/24", "172.16.0.0/24", "172.31.255.0/24", "192.168.1.0/24"]) {
      expect(isClusterRange(range)).toBe(true);
    }
    for (const range of [
      "0.0.0.0/0",
      "10.80.0.0/16",
      "10.80.3.0/25",
      "10.80.3.1/24",
      "10.63.255.0/24",
      "10.128.0.0/24",
      "172.32.0.0/24",
      "192.169.0.0/24",
      "203.0.113.0/24",
      "10.80.03.0/24",
      "10.80.3.0/24 ",
      "10.80.3.0",
      "",
      null,
      24,
    ]) {
      expect({ range, ok: isClusterRange(range) }).toEqual({ range, ok: false });
    }
  });

  it("is one of as many as the blocks hold, less those a machine uses", () => {
    const all = freeRanges("10.64.0.0/10", []);
    expect([all.length, all[0], all.at(-1)]).toEqual([16384, "10.64.0.0/24", "10.127.255.0/24"]);
    expect([...all, ...freeRanges("172.16.0.0/12", []), ...freeRanges("192.168.0.0/16", [])].every(isClusterRange)).toBe(true);
    const used = ["192.168.0.0/17", "192.168.130.0/23", "192.168.255.9/32", "192.167.0.0/16", "192.169.0.0/16", "0.0.0.0/0", "128.0.0.0/1"];
    const left = freeRanges("192.168.0.0/16", used);
    expect([left.length, left[0], left.at(-1)]).toEqual([125, "192.168.128.0/24", "192.168.254.0/24"]);
    // The same rule as the one the helper refuses by.
    expect(freeRanges("192.168.0.0/16", []).filter((range) => !rangeTaken(range, used))).toEqual(left);
    expect(freeRanges("10.64.0.0/10", ["10.0.0.0/8"])).toEqual([]);
    expect(clusterAddress("10.80.3.0/24", 1)).toBe("10.80.3.1");
    expect(clusterAddress("10.80.3.0/24", 254)).toBe("10.80.3.254");
    for (const n of [0, 255, -1, 1.5]) expect(() => clusterAddress("10.80.3.0/24", n)).toThrow(ProtocolError);
  });

  it("shares no address with a network the machine uses, however large", () => {
    expect(rangeTaken(RANGE, ["10.80.3.0/24"])).toBe(true);
    expect(rangeTaken(RANGE, ["10.80.0.0/16"])).toBe(true);
    expect(rangeTaken(RANGE, ["10.80.3.17/32"])).toBe(true);
    expect(rangeTaken(RANGE, ["10.80.4.0/24", "192.168.0.0/16"])).toBe(false);
    expect(rangeTaken(RANGE, ["10.0.0.0/8"])).toBe(true);
    // A default route, also in the two halves a VPN may write it in, is no one's net.
    expect(rangeTaken(RANGE, ["0.0.0.0/0", "0.0.0.0/1", "128.0.0.0/1"])).toBe(false);
    // What can be in the way, and of that the nets that are in it most come first: the rest may be cut.
    expect(usedOfBlocks(["10.64.0.1/32", "203.0.113.0/24", "172.17.0.0/16", "0.0.0.0/1", "10.0.0.0/8", "10.1.0.0/16"])).toEqual(["10.0.0.0/8", "172.17.0.0/16", "10.64.0.1/32"]);
    expect(["10.64.0.1", "172.16.0.1", "192.168.0.1"].every(isClusterAddress)).toBe(true);
    expect(["10.63.0.1", "203.0.113.1", "fd00::1", null].some(isClusterAddress)).toBe(false);
    expect(networkOf("10.80.3.17", 24)).toBe("10.80.3.0/24");
    expect(networkOf("nope", 24)).toBeNull();
  });
});

describe("an endpoint's address", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["10.0.0.4", "10.0.0.4"],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["fd12:3456::9", "fd12:3456::9"],
  ])("%s is taken as %s", (given, plain) => {
    expect(endpointHost(given)).toBe(plain);
  });

  it.each([
    "node2.example.com",
    "",
    "0.0.0.0",
    "127.0.0.1",
    "169.254.169.254",
    "224.0.0.1",
    "255.255.255.255",
    "1.2.3.4:51820",
    "01.2.3.4",
    "::",
    "::1",
    "::ffff:1.2.3.4",
    "::ffff:102:304",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "1.2.3.4\nPostUp = sh",
    7,
    null,
  ])("%j is none", (given) => {
    expect(endpointHost(given)).toBeNull();
  });
});

describe("the peers a node is given", () => {
  it("are a key, an address with a port, and one address of the range each", () => {
    expect(parseWireguardSpec(spec())).toEqual(spec());
    expect(parseWireguardSpec(spec({ peers: [] })).peers).toEqual([]);
    expect(parseWireguardSpec(spec({ peers: [peer(2, { host: "2001:db8::1" })] })).peers[0].host).toBe("2001:db8::1");
  });

  it.each<[string, object]>([
    ["a network as a peer's address", spec({ peers: [peer(2, { address: "10.80.3.0/24" })] })],
    ["a default route", spec({ peers: [peer(2, { address: "0.0.0.0/0" })] })],
    ["a peer outside the range", spec({ peers: [peer(2, { address: "10.80.4.2" })] })],
    ["the range's first address", spec({ peers: [peer(2, { address: "10.80.3.0" })] })],
    ["the range's broadcast address", spec({ peers: [peer(2, { address: "10.80.3.255" })] })],
    ["the node's own address for a peer", spec({ peers: [peer(2, { address: "10.80.3.1" })] })],
    ["one address twice", spec({ peers: [peer(2), peer(3, { address: "10.80.3.2" })] })],
    ["one key twice", spec({ peers: [peer(2), peer(3, { publicKey: KEY(2) })] })],
    ["a range that is none of the blocks'", { address: "203.0.113.1", range: "203.0.113.0/24", peers: [] }],
    ["the whole block", spec({ range: "10.64.0.0/10" })],
    ["a command beside the peer", spec({ peers: [peer(2, { postUp: "sh" })] })],
    ["a command beside the peers", { ...spec(), PostUp: "sh" }],
    ["a key with a line break", spec({ peers: [peer(2, { publicKey: `${KEY(2)}\nPostUp = sh` })] })],
    ["a key that is none", spec({ peers: [peer(2, { publicKey: "AAAA" })] })],
    ["a name for an endpoint", spec({ peers: [peer(2, { host: "node2.example.com" })] })],
    ["an endpoint with an option", spec({ peers: [peer(2, { host: "1.2.3.4 --help" })] })],
    ["an endpoint in the range itself", spec({ peers: [peer(2, { host: "10.80.3.9" })] })],
    ["an IPv6 endpoint not in its plain form", spec({ peers: [peer(2, { host: "2001:DB8::1" })] })],
    ["port 0", spec({ peers: [peer(2, { port: 0 })] })],
    ["a port as text", spec({ peers: [peer(2, { port: "51820" })] })],
    ["more peers than a cluster has", spec({ peers: Array.from({ length: CLUSTER_NODES_MAX }, (_, i) => peer(i + 2)) })],
  ])("are refused with %s", (_what, value) => {
    expect(() => parseWireguardSpec(value)).toThrow(ProtocolError);
  });

  it("may be none at all any more", () => {
    expect(parseWireguardOrder({ off: true })).toBeNull();
    expect(parseWireguardOrder(spec())).toEqual(spec());
    const { publicKey, address } = peer(2);
    expect(parseWireguardOrder({ keep: [{ publicKey, address }] })).toEqual({ keep: [{ publicKey, address }] });
    expect(parseWireguardOrder({ keep: [] })).toEqual({ keep: [] });
    const many = Array.from({ length: CLUSTER_NODES_MAX }, () => ({ publicKey, address }));
    for (const keep of [null, [peer(2)], [{ publicKey }], [{ publicKey, address: "8.8.8.8" }], [{ publicKey: "AAAA", address }], many]) {
      expect(() => parseWireguardOrder({ keep })).toThrow(ProtocolError);
    }
    for (const value of [{ off: false }, { off: true, peers: [] }, { off: true, keep: [] }, { ...spec(), keep: [] }, null, []]) {
      expect(() => parseWireguardOrder(value)).toThrow(ProtocolError);
    }
  });
});

const ID = "0f7d2a6c-3f55-4a0e-9b62-6f0d7f6a1b2c";
const config = (more: object = {}) => ({ clusterId: ID, self: "Node-1", nodes: [{ id: "Node-2", address: "10.80.3.2" }], restart: true, ...more });

describe("CloudNet's cluster as a node is told it", () => {
  it("is the cluster's id, the node's own, and the other nodes'", () => {
    expect(parseClusterConfigSpec(config())).toEqual(config());
    expect(parseClusterConfigOrder({ local: true })).toBeNull();
  });

  it.each<[string, unknown]>([
    ["no cluster id", config({ clusterId: "x" })],
    ["itself among the others", config({ nodes: [{ id: "node-1", address: "10.80.3.2" }] })],
    ["a node twice", config({ nodes: [{ id: "a", address: "10.80.3.2" }, { id: "A", address: "10.80.3.3" }] })],
    ["an address twice", config({ nodes: [{ id: "a", address: "10.80.3.2" }, { id: "b", address: "10.80.3.2" }] })],
    ["a public address", config({ nodes: [{ id: "a", address: "203.0.113.2" }] })],
    ["every address", config({ nodes: [{ id: "a", address: "0.0.0.0" }] })],
    ["a listener of the panel's choice", { ...config(), listen: "0.0.0.0" }],
    ["an id with a path", config({ self: "../x" })],
    ["a restart that is no yes or no", config({ restart: "yes" })],
    ["both at once", { ...config(), local: true }],
  ])("is refused with %s", (_what, value) => {
    expect(() => parseClusterConfigOrder(value)).toThrow(ProtocolError);
  });
});

describe("what a node says of its cluster", () => {
  const status = (more: object = {}) => ({
    publicKey: KEY(1),
    cloudnet: "active",
    wireguard: { address: "10.80.3.1", range: RANGE, up: true, peers: [{ ...peer(2), handshakeSeconds: 12 }] },
    config: { mode: "cluster", self: "Node-1", nodes: [{ id: "Node-2", address: "10.80.3.2" }] },
    used: ["172.17.0.0/16"],
    ...more,
  });

  it("is read field by field", () => {
    expect(parseClusterStatus(status())).toEqual(status());
    const alone = status({ wireguard: null, config: { mode: "local" }, cloudnet: "inactive", used: [] });
    expect(parseClusterStatus(alone)).toEqual(alone);
  });

  it.each<[string, object]>([
    ["a private key beside it", status({ privateKey: KEY(3) })],
    ["a cluster id in its config", status({ config: { mode: "cluster", self: "Node-1", nodes: [], clusterId: ID } })],
    ["another unit state", status({ cloudnet: "<b>" })],
    ["a network that is none", status({ used: ["x"] })],
    ["a handshake in the future", status({ wireguard: { address: "10.80.3.1", range: RANGE, up: true, peers: [{ ...peer(2), handshakeSeconds: -1 }] } })],
    ["too many networks", status({ used: Array.from({ length: 129 }, () => "10.0.0.0/8") })],
  ])("is refused with %s", (_what, value) => {
    expect(() => parseClusterStatus(value)).toThrow(ProtocolError);
  });
});
