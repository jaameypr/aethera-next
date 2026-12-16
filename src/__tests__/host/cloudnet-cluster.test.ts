import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { rangeTaken, type CloudnetUnitState, type WireguardPeer, type WireguardSpec } from "@/host/protocol/cluster";
import type { CloudnetConfig } from "@/host/cloudnet/config";
import type { ClusterPorts } from "@/host/cloudnet/helper/cluster";
import type { PeerRule, WireguardSystem } from "@/host/cloudnet/helper/wireguard-system";

// The root helper's part of a network over several machines (#63): the
// node's WireGuard key, its peers, the firewall rules that let them in, and
// CloudNet's config. It trusts neither the runner nor the panel.

const exec = vi.hoisted(() => ({ calls: [] as { file: string; args: string[]; options: Record<string, unknown> }[], out: "" }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((file: string, args: string[], options: Record<string, unknown>, done: (...a: unknown[]) => void) => {
      exec.calls.push({ file, args, options });
      queueMicrotask(() => done(null, exec.out, ""));
      return {};
    }),
  };
});

const { ClusterKeeper, peerPorts, publicKeyOf, rulesOf, wireguardConfig } = await import("@/host/cloudnet/helper/cluster");
const { neighbours, realWireguardSystem, resolvers, routedNetworks, usedBy, WIREGUARD_INTERFACE } = await import("@/host/cloudnet/helper/wireguard-system");
const { parseHelperRequest, HELPER_LINE_MAX } = await import("@/host/cloudnet/helper/request");
const { runHelper } = await import("@/host/cloudnet/helper/main");
const { applyClusterFile, mergeCluster, parseClusterFile } = await import("@/host/cloudnet/cluster-file");

const ID = "0f7d2a6c-3f55-4a0e-9b62-6f0d7f6a1b2c";
const RANGE = "10.80.3.0/24";
const KEY = (n: number) => `${String.fromCharCode(65 + n).repeat(42)}A=`;
const peer = (n: number, more: Partial<WireguardPeer> = {}): WireguardPeer => ({
  publicKey: KEY(n),
  host: `203.0.113.${n}`,
  port: 51820,
  address: `10.80.3.${n}`,
  ...more,
});
const spec = (...peers: WireguardPeer[]): WireguardSpec => ({ address: "10.80.3.1", range: RANGE, peers });
const PORTS: ClusterPorts = { wireguardPort: 51820, nodePort: 1410, restPort: 2812, sshPorts: [22] };
/** What a peer may reach with these: CloudNet's node port and its services, without WireGuard's own port between them. */
const OPEN = "1410,44955:51819,51821:65535";
const placed = (one: WireguardSpec) => ({ spec: one, port: 51820, open: [OPEN] });
const linux = process.platform === "linux";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-cluster-"));
  exec.calls.length = 0;
  exec.out = "";
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A machine that does what it is told, and fails once at the step `fail` names. */
function machine() {
  const rules = new Map<string, PeerRule>();
  const m = {
    link: false,
    addresses: [] as string[],
    config: "",
    routes: new Set<string>(),
    unreadable: false,
    rules,
    used: ["172.17.0.0/16"],
    handshakes: new Map<string, number>(),
    calls: [] as string[],
    fail: null as string | null,
    cloudnet: "active" as CloudnetUnitState,
    restarted: 0,
    stopped: 0,
  };
  const step = (name: string) => {
    m.calls.push(name);
    if (m.fail !== name) return;
    m.fail = null;
    throw new Error(`${name} failed`);
  };
  const system: WireguardSystem = {
    linkExists: async () => m.link,
    interfaceAddresses: () => m.addresses,
    linkAdd: async () => {
      step("linkAdd");
      if (m.link) throw new Error("File exists");
      m.link = true;
    },
    linkDelete: async () => {
      step("linkDelete");
      m.link = false;
      m.addresses = [];
      m.config = "";
    },
    syncConfig: async (file) => {
      step("syncConfig");
      m.config = await readFile(file, "utf-8");
    },
    setAddress: async (address) => {
      step("setAddress");
      m.addresses = [...new Set([...m.addresses, address])];
    },
    linkUp: async () => step("linkUp"),
    giveUpSooner: async () => step("giveUpSooner"),
    fallbackRoute: async (range, on) => {
      step("fallbackRoute");
      if (on) m.routes.add(range);
      else m.routes.delete(range);
    },
    allow: async (rule) => {
      step("allow");
      rules.set(JSON.stringify(rule), rule);
    },
    unallow: async (rule) => {
      step("unallow");
      rules.delete(JSON.stringify(rule));
    },
    handshakes: async () => m.handshakes,
    usedNetworks: async () => {
      if (m.unreadable) throw new Error("/proc/net/route cannot be read");
      return m.used;
    },
    cloudnetState: async () => m.cloudnet,
    stopCloudnet: async () => {
      m.stopped++;
    },
  };
  const keeper = new ClusterKeeper({
    dir,
    system,
    restartCloudnet: async () => {
      step("restart");
      m.restarted++;
    },
    now: () => 2_000_000_000_000,
  });
  return { m, keeper };
}

const hosts = (rules: Iterable<PeerRule>) => [...rules].map((r) => (r.kind === "endpoint" ? r.host : r.address)).sort();

describe("the node's WireGuard key", () => {
  it("is made on the node once, is its own, and only the public half is told", async () => {
    const { keeper } = machine();
    const status = await keeper.status();
    const again = await keeper.status();
    expect(status.publicKey).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(again.publicKey).toBe(status.publicKey);
    const secret = (await readFile(path.join(dir, "wireguard", "private.key"), "utf-8")).trim();
    expect(publicKeyOf(secret)).toBe(status.publicKey);
    expect(JSON.stringify(status)).not.toContain(secret);
    if (linux) {
      expect((await stat(path.join(dir, "wireguard"))).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(dir, "wireguard", "private.key"))).mode & 0o777).toBe(0o600);
    }
  });

  it("has the public half Curve25519 gives it (RFC 7748, 6.1)", () => {
    const base64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
    expect(publicKeyOf(base64("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb"))).toBe(
      base64("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"),
    );
  });

  it("is never a peer's: a node is not its own peer", async () => {
    const { keeper } = machine();
    const { publicKey } = await keeper.status();
    await expect(keeper.wireguard(spec(peer(2, { publicKey })), PORTS)).rejects.toMatchObject({ code: "REFUSED" });
  });
});

describe("WireGuard's configuration", () => {
  it("lets each peer have its one address, and holds nothing that runs a command", () => {
    const text = wireguardConfig(spec(peer(2), peer(3, { host: "2001:db8::1", port: 4000 })), KEY(9), 51820);
    expect(text).toBe(
      [
        "[Interface]",
        `PrivateKey = ${KEY(9)}`,
        "ListenPort = 51820",
        "",
        "[Peer]",
        `PublicKey = ${KEY(2)}`,
        "Endpoint = 203.0.113.2:51820",
        "AllowedIPs = 10.80.3.2/32",
        "PersistentKeepalive = 25",
        "",
        "[Peer]",
        `PublicKey = ${KEY(3)}`,
        "Endpoint = [2001:db8::1]:4000",
        "AllowedIPs = 10.80.3.3/32",
        "PersistentKeepalive = 25",
        "",
      ].join("\n"),
    );
    expect(text).not.toMatch(/PostUp|PreUp|PostDown|SaveConfig|Table|DNS/i);
  });

  it("lets in WireGuard's port from each peer's address alone, and a peer's address on the interface alone", () => {
    expect(rulesOf(placed(spec(peer(2), peer(3, { host: "203.0.113.2" }))))).toEqual([
      { kind: "endpoint", host: "203.0.113.2", port: 51820 },
      { kind: "peer", address: "10.80.3.2", own: "10.80.3.1", ports: OPEN },
      { kind: "peer", address: "10.80.3.3", own: "10.80.3.1", ports: OPEN },
    ]);
    expect(rulesOf(null)).toEqual([]);
  });
});

describe("setting a node's peers", () => {
  it("sets up the interface, the rules and the way back, and can be done again", async () => {
    const { m, keeper } = machine();
    const status = await keeper.wireguard(spec(peer(2)), PORTS);
    expect(m).toMatchObject({ link: true, addresses: ["10.80.3.1"], routes: new Set([RANGE]) });
    expect(m.config).toContain("AllowedIPs = 10.80.3.2/32");
    expect(hosts(m.rules.values())).toEqual(["10.80.3.2", "203.0.113.2"]);
    expect(status.wireguard).toEqual({
      address: "10.80.3.1",
      range: RANGE,
      up: true,
      peers: [{ ...peer(2), handshakeSeconds: null }],
    });
    const before = m.calls.length;
    await keeper.wireguard(spec(peer(2)), PORTS);
    expect(m.calls.slice(before)).not.toContain("linkAdd");
    expect(m.calls.slice(before)).not.toContain("allow");
    // The configuration holds the key: it does not stay.
    expect((await readdir(path.join(dir, "wireguard"))).sort()).toEqual(["private.key", "state.json"]);
  });

  it("takes a peer's rules away with the peer, and everything when there are no peers any more", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2), peer(3)), PORTS);
    await keeper.wireguard(spec(peer(3)), PORTS);
    expect(hosts(m.rules.values())).toEqual(["10.80.3.3", "203.0.113.3"]);
    expect(m.config).not.toContain(KEY(2));
    const status = await keeper.wireguard(null, PORTS);
    expect(status.wireguard).toBeNull();
    expect(m).toMatchObject({ link: false, routes: new Set() });
    expect(m.rules.size).toBe(0);
  });

  it("keeps the rule of an address two peers share while one of them is left", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2), peer(3, { host: "203.0.113.2" })), PORTS);
    await keeper.wireguard(spec(peer(3, { host: "203.0.113.2" })), PORTS);
    expect(hosts(m.rules.values())).toEqual(["10.80.3.3", "203.0.113.2"]);
  });

  it.each(["allow", "fallbackRoute", "linkAdd", "syncConfig", "setAddress", "linkUp"])(
    "leaves a node without peers as it was when %s fails",
    async (fail) => {
      const { m, keeper } = machine();
      m.fail = fail;
      await expect(keeper.wireguard(spec(peer(2)), PORTS)).rejects.toThrow(/as it was: .* failed/);
      expect(m.rules.size).toBe(0);
      expect(m).toMatchObject({ link: false, routes: new Set() });
      expect((await keeper.status()).wireguard).toBeNull();
      // And it can be tried again.
      expect((await keeper.wireguard(spec(peer(2)), PORTS)).wireguard?.up).toBe(true);
    },
  );

  it.each(["allow", "syncConfig", "setAddress", "linkUp"])("puts the peers before back when %s fails", async (fail) => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    m.fail = fail;
    await expect(keeper.wireguard(spec(peer(2), peer(3)), PORTS)).rejects.toThrow(/as it was/);
    expect(hosts(m.rules.values())).toEqual(["10.80.3.2", "203.0.113.2"]);
    expect(m.config).toContain(KEY(2));
    expect(m.config).not.toContain(KEY(3));
    expect((await keeper.status()).wireguard?.peers.map((p) => p.publicKey)).toEqual([KEY(2)]);
  });

  it("clears up after a helper that was killed half way", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    // Killed after its rules were added and before it was done.
    await writeFile(
      path.join(dir, "wireguard", "state.json"),
      JSON.stringify({ current: placed(spec(peer(2))), next: placed(spec(peer(2), peer(4))) }),
      { mode: 0o600 },
    );
    for (const rule of rulesOf(placed(spec(peer(4))))) m.rules.set(JSON.stringify(rule), rule);
    expect((await keeper.status()).wireguard?.peers).toHaveLength(1);
    await keeper.wireguard(spec(peer(2)), PORTS);
    expect(hosts(m.rules.values())).toEqual(["10.80.3.2", "203.0.113.2"]);
  });

  it("is refused for a range this machine uses already, before anything changes", async () => {
    const { m, keeper } = machine();
    m.used = ["10.80.0.0/16"];
    await expect(keeper.wireguard(spec(peer(2)), PORTS)).rejects.toMatchObject({ code: "RANGE_TAKEN" });
    expect(m.calls).toEqual([]);
  });

  it("is refused for a range with one address this machine uses, or inside a net it routes, however large", async () => {
    const { m, keeper } = machine();
    // Through the large one, a host that this machine never talked to before would be reached by the peer's tunnel instead.
    for (const used of ["10.80.3.1/32", "10.80.3.254/32", "10.0.0.0/8"]) {
      m.used = ["0.0.0.0/1", used];
      await expect(keeper.wireguard(spec(peer(2)), PORTS), used).rejects.toMatchObject({ code: "RANGE_TAKEN" });
    }
    expect(m.calls).toEqual([]);
    m.used = ["0.0.0.0/1", "10.80.4.1/32"];
    expect((await keeper.wireguard(spec(peer(2)), PORTS)).wireguard?.up).toBe(true);
  });

  it("is refused for a network far down the list, which an answer to the panel does not hold", async () => {
    const { m, keeper } = machine();
    m.used = [...Array.from({ length: 300 }, (_, i) => `10.${64 + (i % 8)}.${i % 250}.0/24`), "203.0.113.0/24", "172.16.0.0/12", RANGE];
    await expect(keeper.wireguard(spec(peer(2)), PORTS)).rejects.toMatchObject({ code: "RANGE_TAKEN" });
    expect(m.calls).toEqual([]);
    const { used } = await keeper.status();
    expect(used).toHaveLength(128);
    // Nor what no range could meet: the panel has no use for it.
    expect(used).not.toContain("203.0.113.0/24");
    // The net that is in the way most is never what is cut.
    expect(used[0]).toBe("172.16.0.0/12");
  });

  it("is refused while the machine cannot say what it uses", async () => {
    const { m, keeper } = machine();
    m.unreadable = true;
    await expect(keeper.wireguard(spec(peer(2)), PORTS)).rejects.toThrow(/cannot be read/);
    expect(m.calls).toEqual([]);
  });

  it("takes a peer away also when a net of this range came up since", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2), peer(3)), PORTS);
    m.used = [RANGE];
    await keeper.wireguard(spec(peer(3)), PORTS);
    expect(m.config).not.toContain(KEY(2));
  });

  it("leaves no route of the range before when it gets another", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    const other: WireguardSpec = { address: "10.90.7.1", range: "10.90.7.0/24", peers: [peer(2, { address: "10.90.7.2" })] };
    m.fail = "linkUp";
    await expect(keeper.wireguard(other, PORTS)).rejects.toThrow(/as it was/);
    expect([...m.routes]).toEqual([RANGE]);
    await keeper.wireguard(other, PORTS);
    expect([...m.routes]).toEqual(["10.90.7.0/24"]);
    await keeper.wireguard(null, PORTS);
    expect([...m.routes]).toEqual([]);
  });

  it("puts new rules in place of those made with other ports", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    await keeper.wireguard(spec(peer(2)), { ...PORTS, servicePorts: [50000, 50010] });
    expect([...m.rules.values()].flatMap((rule) => (rule.kind === "peer" ? [rule.ports] : []))).toEqual(["1410,50000:50010"]);
  });

  it("makes the interface anew when it has another address", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    await keeper.wireguard({ ...spec(peer(2)), address: "10.80.3.7" }, PORTS);
    expect(m.addresses).toEqual(["10.80.3.7"]);
  });

  it("tells how long ago each peer was heard of", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2), peer(3)), PORTS);
    m.handshakes = new Map([
      [KEY(2), 1_999_999_988],
      [KEY(3), 0],
    ]);
    expect((await keeper.status()).wireguard?.peers.map((p) => p.handshakeSeconds)).toEqual([12, null]);
  });

  it("comes back at boot as it was, without a word to the firewall", async () => {
    const { m, keeper } = machine();
    expect(await keeper.up()).toMatch(/no WireGuard/);
    await keeper.wireguard(spec(peer(2)), PORTS);
    Object.assign(m, { link: false, addresses: [], config: "", routes: new Set(), calls: [] });
    expect(await keeper.up()).toMatch(/10\.80\.3\.1, 1 peer/);
    expect(m).toMatchObject({ link: true, addresses: ["10.80.3.1"], routes: new Set([RANGE]) });
    expect(m.calls).not.toContain("allow");
  });

  it("makes the machine give up a node that is gone sooner, at boot too, and is in place where that cannot be set", async () => {
    const { m, keeper } = machine();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await keeper.up();
      expect(m.calls).not.toContain("giveUpSooner");
      await keeper.wireguard(spec(peer(2)), PORTS);
      expect(m.calls).toContain("giveUpSooner");
      Object.assign(m, { link: false, addresses: [], calls: [], fail: "giveUpSooner" });
      expect(await keeper.up()).toMatch(/1 peer/);
      expect(m.calls).toContain("giveUpSooner");
      expect(error).toHaveBeenCalledWith(expect.stringContaining("giveUpSooner failed"));
    } finally {
      error.mockRestore();
    }
  });
});

/** A peer as an order that only takes peers away names it. */
const named = (...peers: WireguardPeer[]) => peers.map(({ publicKey, address }) => ({ publicKey, address }));

describe("ending a node's peers but those named", () => {
  const stored = async () => JSON.parse(await readFile(path.join(dir, "wireguard", "state.json"), "utf-8"));

  it("shuts the others out at once and for good, and leaves CloudNet and those named as they are", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2), peer(3)), PORTS);
    await keeper.config(clusterSpec({ nodes: [{ id: "Node-2", address: "10.80.3.2" }, { id: "Node-3", address: "10.80.3.3" }] }));
    const status = await keeper.keep(named(peer(2)));
    expect(status.wireguard).toMatchObject({ address: "10.80.3.1", up: true, peers: [{ publicKey: KEY(2) }] });
    expect(m.config).toContain(KEY(2));
    expect(m.config).not.toContain(KEY(3));
    expect(hosts(m.rules.values())).toEqual(["10.80.3.2", "203.0.113.2"]);
    expect(await stored()).toEqual({ current: placed(spec(peer(2))) });
    expect((await clusterFile()).nodes).toEqual([{ id: "Node-2", address: "10.80.3.2" }]);
    expect(m).toMatchObject({ restarted: 1, stopped: 0, link: true, addresses: ["10.80.3.1"] });
    // After a start of the machine, too.
    Object.assign(m, { link: false, addresses: [], config: "" });
    await keeper.up();
    expect(m.config).not.toContain(KEY(3));
  });

  it("can end all of them, and CloudNet's listener stays where it is", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    await keeper.config(clusterSpec());
    expect((await keeper.keep([])).wireguard).toMatchObject({ up: true, peers: [] });
    expect(m.rules.size).toBe(0);
    expect(await clusterFile()).toMatchObject({ mode: "cluster", address: "10.80.3.1", nodes: [] });
  });

  it("lets nobody in, and does nothing where there is nobody to end", async () => {
    const { m, keeper } = machine();
    expect((await keeper.keep(named(peer(2)))).wireguard).toBeNull();
    expect(m.calls).toEqual([]);
    await keeper.wireguard(spec(peer(2)), PORTS);
    const before = m.calls.length;
    expect((await keeper.keep(named(peer(2), peer(9)))).wireguard?.peers).toHaveLength(1);
    expect(m.calls.slice(before)).toEqual([]);
  });

  it("ends one whose key is named with another address, and one whose address is named with another key", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2), peer(3)), PORTS);
    await keeper.keep(named(peer(2, { address: "10.80.3.9" }), peer(3, { publicKey: KEY(9) })));
    expect(m.config).not.toContain("[Peer]");
  });

  it.each(["syncConfig", "setAddress", "unallow"])("never puts one back when %s fails, and ends it when it is asked again", async (fail) => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2), peer(3)), PORTS);
    await keeper.config(clusterSpec({ nodes: [{ id: "Node-3", address: "10.80.3.3" }] }));
    m.fail = fail;
    await expect(keeper.keep(named(peer(2)))).rejects.toThrow(`${fail} failed`);
    // What a start of the machine would bring back.
    expect((await stored()).current.spec.peers).toHaveLength(1);
    await keeper.keep(named(peer(2)));
    expect(m.config).not.toContain(KEY(3));
    expect(hosts(m.rules.values())).toEqual(["10.80.3.2", "203.0.113.2"]);
    expect(await stored()).toEqual({ current: placed(spec(peer(2))) });
    expect((await clusterFile()).nodes).toEqual([]);
  });

  it("ends what a helper that was killed half way had let in", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    const wish = placed(spec(peer(2), peer(4)));
    await writeFile(path.join(dir, "wireguard", "state.json"), JSON.stringify({ current: placed(spec(peer(2))), next: wish }), { mode: 0o600 });
    for (const rule of rulesOf(placed(spec(peer(4))))) m.rules.set(JSON.stringify(rule), rule);
    m.config = wireguardConfig(wish.spec, "key", 51820);
    await keeper.keep(named(peer(2)));
    expect(m.config).not.toContain(KEY(4));
    expect(hosts(m.rules.values())).toEqual(["10.80.3.2", "203.0.113.2"]);
    expect(await stored()).toEqual({ current: placed(spec(peer(2))) });
  });
});

const clusterSpec = (more: object = {}) => ({
  clusterId: ID,
  self: "Node-1",
  nodes: [{ id: "Node-2", address: "10.80.3.2" }],
  restart: true,
  ...more,
});
const clusterFile = async () => JSON.parse(await readFile(path.join(dir, "cluster", "cluster.json"), "utf-8"));

describe("CloudNet's config of a cluster", () => {
  it("takes the node's WireGuard address as the listener's, whatever is asked", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    expect(await keeper.config(clusterSpec())).toBe("restarting");
    expect(await clusterFile()).toEqual({
      mode: "cluster",
      clusterId: ID,
      self: "Node-1",
      address: "10.80.3.1",
      nodes: [{ id: "Node-2", address: "10.80.3.2" }],
    });
    expect(m.restarted).toBe(1);
    const status = await keeper.status();
    expect(status.config).toEqual({ mode: "cluster", self: "Node-1", nodes: [{ id: "Node-2", address: "10.80.3.2" }] });
    expect(JSON.stringify(status)).not.toContain(ID);
  });

  it("is refused before WireGuard is up, and for a node that is no peer", async () => {
    const { m, keeper } = machine();
    await expect(keeper.config(clusterSpec())).rejects.toMatchObject({ code: "REFUSED" });
    await keeper.wireguard(spec(peer(2)), PORTS);
    const stranger = clusterSpec({ nodes: [{ id: "x", address: "10.80.3.9" }] });
    await expect(keeper.config(stranger)).rejects.toMatchObject({ code: "REFUSED" });
    Object.assign(m, { link: false, addresses: [] });
    await expect(keeper.config(clusterSpec())).rejects.toThrow(/not up/);
    expect(m.restarted).toBe(0);
    await expect(clusterFile()).rejects.toThrow();
  });

  it("holds WireGuard in place while CloudNet listens on it", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    await keeper.config(clusterSpec({ restart: false }));
    expect(m.restarted).toBe(0);
    await expect(keeper.wireguard(null, PORTS)).rejects.toMatchObject({ code: "REFUSED" });
    const other = { ...spec(peer(2)), address: "10.80.3.8" };
    await expect(keeper.wireguard(other, PORTS)).rejects.toMatchObject({ code: "REFUSED" });
    expect(m.link).toBe(true);
    expect(await keeper.config(null)).toBe("restarting");
    expect(await clusterFile()).toEqual({ mode: "local" });
    expect((await keeper.wireguard(null, PORTS)).wireguard).toBeNull();
  });

  it("lets WireGuard go once CloudNet is stopped, which is alone should it start again", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    await keeper.config(clusterSpec());
    m.cloudnet = "changing";
    await expect(keeper.wireguard(null, PORTS)).rejects.toMatchObject({ code: "REFUSED" });
    m.cloudnet = "inactive";
    // Never to another address, stopped or not.
    await expect(keeper.wireguard({ ...spec(peer(2)), address: "10.80.3.8" }, PORTS)).rejects.toMatchObject({ code: "REFUSED" });
    expect((await keeper.wireguard(null, PORTS)).wireguard).toBeNull();
    expect(await clusterFile()).toEqual({ mode: "local" });
    expect(m.link).toBe(false);
  });

  it("does not restart a node that was in no cluster", async () => {
    const { m, keeper } = machine();
    expect(await keeper.config(null)).toBe("saved");
    expect(m.restarted).toBe(0);
  });

  it("stays as it was when CloudNet cannot be restarted", async () => {
    const { m, keeper } = machine();
    await keeper.wireguard(spec(peer(2)), PORTS);
    m.fail = "restart";
    await expect(keeper.config(clusterSpec())).rejects.toThrow(/restart failed/);
    await expect(clusterFile()).rejects.toThrow();
    await keeper.config(clusterSpec());
    m.fail = "restart";
    await expect(keeper.config(null)).rejects.toThrow(/restart failed/);
    expect(await clusterFile()).toMatchObject({ mode: "cluster" });
  });
});

describe("CloudNet's config.json", () => {
  const CONFIG = {
    language: "en_US",
    identity: { uniqueId: "Node-X9FN", listeners: [{ host: "127.0.0.1", port: 1410 }], properties: {} },
    clusterConfig: { clusterId: "138be318-5589-4fd3-9bd7-c7dce698df0c", nodes: [] },
    ipWhitelist: ["127.0.0.1", "203.0.113.99"],
    processTerminationTimeoutSeconds: 60,
    forceInitialClusterDataSync: false,
    jvmCommand: "/usr/lib/jvm/temurin-25-jre-amd64/bin/java",
    hostAddress: "127.0.0.1",
    ipAliases: { public: "0.0.0.0" },
    properties: { database_provider: "xodus" },
  };
  const file = {
    mode: "cluster" as const,
    clusterId: ID,
    self: "Node-X9FN",
    address: "10.80.3.1",
    nodes: [{ id: "Node-2", address: "10.80.3.2" }],
  };

  it("gets the listener, the address of its services, who may connect and the other nodes; the rest stays", () => {
    const merged = mergeCluster(CONFIG, file, 1410);
    expect(merged).toEqual({
      ...CONFIG,
      identity: { uniqueId: "Node-X9FN", listeners: [{ host: "10.80.3.1", port: 1410 }], properties: {} },
      clusterConfig: { clusterId: ID, nodes: [{ uniqueId: "Node-2", listeners: [{ host: "10.80.3.2", port: 1410 }] }] },
      ipWhitelist: ["127.0.0.1", "10.80.3.1", "10.80.3.2"],
      forceInitialClusterDataSync: true,
      hostAddress: "10.80.3.1",
    });
    // Back alone: as the install made it, with its own id and the cluster's.
    expect(mergeCluster(merged, { mode: "local" }, 1410)).toEqual({
      ...CONFIG,
      clusterConfig: { clusterId: ID, nodes: [] },
      ipWhitelist: ["127.0.0.1"],
    });
  });

  it("has no listener and no service address but the node's own in the cluster", () => {
    const open = { ...CONFIG, hostAddress: "203.0.113.5", identity: { uniqueId: "a", listeners: [{ host: "0.0.0.0", port: 1410 }] } };
    const merged = mergeCluster(open, file, 1410);
    expect(JSON.stringify(merged)).not.toContain("203.0.113");
    expect((merged.identity as { listeners: unknown }).listeners).toEqual([{ host: "10.80.3.1", port: 1410 }]);
  });

  it.each([null, [], "x", {}, { identity: {} }])("is not guessed at: %j is refused", (config) => {
    expect(() => mergeCluster(config, file, 1410)).toThrow();
  });

  async function node(config: unknown, cluster?: unknown) {
    const cloudnetDir = path.join(dir, "opt");
    await mkdir(cloudnetDir);
    await writeFile(path.join(cloudnetDir, "config.json"), JSON.stringify(config), { mode: 0o640 });
    if (cluster !== undefined) {
      await mkdir(path.join(dir, "cluster"));
      await writeFile(path.join(dir, "cluster", "cluster.json"), JSON.stringify(cluster), { mode: 0o640 });
    }
    const configPath = path.join(dir, "cloudnet.json");
    const own: CloudnetConfig = {
      // A plain absolute path is all the config takes: on Windows there is none.
      cloudnetDir: linux ? cloudnetDir : "/opt/cloudnet",
      restUrl: "http://127.0.0.1:2812",
      cloudnetVersion: "4.0.0-RC17",
      proxyPort: 25565,
      sshPorts: [22],
      nodePort: 1410,
      restPort: 2812,
      wireguardPort: 51820,
      eulaAcceptedAt: "2026-12-13T10:00:00Z",
    };
    await writeFile(configPath, JSON.stringify(own), { mode: 0o644 });
    return { configPath, file: path.join(cloudnetDir, "config.json") };
  }

  it("is not touched on a node that was never in a cluster", async () => {
    const { configPath, file: at } = await node(CONFIG);
    expect(await applyClusterFile(path.join(dir, "cluster"), { configPath })).toMatch(/no cluster/);
    expect(JSON.parse(await readFile(at, "utf-8"))).toEqual(CONFIG);
  });

  it("is not merged, and CloudNet does not start, while the machine does not have the address", async () => {
    const { configPath, file: at } = await node(CONFIG, file);
    await expect(applyClusterFile(path.join(dir, "cluster"), { configPath, hasAddress: () => false })).rejects.toThrow(/WireGuard is not up/);
    expect(JSON.parse(await readFile(at, "utf-8"))).toEqual(CONFIG);
  });

  it.runIf(linux)("is merged before a start, whole, and not for others to read", async () => {
    const { configPath, file: at } = await node(CONFIG, file);
    await applyClusterFile(path.join(dir, "cluster"), { configPath, hasAddress: (a) => a === "10.80.3.1" });
    expect(JSON.parse(await readFile(at, "utf-8"))).toEqual(mergeCluster(CONFIG, file, 1410));
    expect((await stat(at)).mode & 0o777).toBe(0o640);
  });

  it("takes only a cluster file as the helper writes it", () => {
    expect(parseClusterFile(file)).toEqual(file);
    expect(parseClusterFile({ mode: "local" })).toEqual({ mode: "local" });
    for (const value of [
      { ...file, address: "0.0.0.0" },
      { ...file, address: "203.0.113.1" },
      { ...file, address: "10.80.3.2" },
      { ...file, jvmCommand: "/tmp/x" },
      { mode: "local", address: "0.0.0.0" },
      { mode: "open" },
      null,
    ]) {
      expect(() => parseClusterFile(value), JSON.stringify(value)).toThrow();
    }
  });
});

describe("the helper's verbs of a cluster", () => {
  const CONFIG = { ...PORTS } as CloudnetConfig;
  async function ask(request: unknown, cluster?: InstanceType<typeof ClusterKeeper>) {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    const logs: string[] = [];
    const done = runHelper({
      input,
      output,
      admit: async () => null,
      config: async () => CONFIG,
      book: path.join(dir, "ports.json"),
      system: {} as never,
      cluster,
      log: (line) => logs.push(line),
    });
    input.write(`${JSON.stringify(request)}\n`);
    await done;
    return { answer: JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>, logs };
  }

  it("fit in a request line, also for the largest cluster", () => {
    const peers = Array.from({ length: 15 }, (_, i) => ({
      publicKey: `${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i].repeat(42)}A=`,
      host: `2001:db8:ffff:ffff:ffff:ffff:ffff:ff${(i + 16).toString(16)}`,
      port: 51820,
      address: `10.127.255.${i + 200}`,
    }));
    const line = JSON.stringify({ verb: "wireguard", address: "10.127.255.199", range: "10.127.255.0/24", peers });
    expect(Buffer.byteLength(line)).toBeLessThan(HELPER_LINE_MAX);
    expect(parseHelperRequest(line)).toMatchObject({ verb: "wireguard" });
    expect(parseHelperRequest(JSON.stringify({ verb: "wireguardKeep", peers: named(...peers) }))).toMatchObject({ verb: "wireguardKeep" });
    const nodes = peers.map((p, i) => ({ id: `${"n".repeat(60)}-${i}`, address: p.address }));
    expect(Buffer.byteLength(JSON.stringify({ verb: "clusterConfig", ...clusterSpec({ nodes }) }))).toBeLessThan(HELPER_LINE_MAX);
  });

  it.each([
    { verb: "wireguard", ...spec(peer(2)), postUp: "sh" },
    { verb: "wireguard", ...spec(peer(2, { address: "0.0.0.0/0" })) },
    { verb: "wireguard" },
    { verb: "wireguardOff", address: "10.80.3.1" },
    { verb: "wireguardKeep" },
    { verb: "wireguardKeep", peers: [peer(2)] },
    { verb: "wireguardKeep", peers: named(peer(2)), range: RANGE },
    { verb: "wireguardKeep", peers: named(peer(2, { address: "203.0.113.1" })) },
    { verb: "clusterConfig", ...clusterSpec(), address: "0.0.0.0" },
    { verb: "clusterLocal", restart: false },
    { verb: "cluster", port: 1 },
    { verb: "stopCloudnet", unit: "ssh.service" },
  ])("take their own fields and no other: %j is refused", async (request) => {
    const { keeper, m } = machine();
    expect((await ask(request, keeper)).answer).toMatchObject({ ok: false, code: "REFUSED" });
    expect(m.calls).toEqual([]);
    expect(m.stopped).toBe(0);
  });

  it("go through: status, peers, config, alone again, stop; and the log names no key and no cluster id", async () => {
    const { keeper, m } = machine();
    const status = await ask({ verb: "cluster" }, keeper);
    expect(status.answer).toMatchObject({ ok: true, cluster: { wireguard: null, config: { mode: "local" } } });
    const set = await ask({ verb: "wireguard", ...spec(peer(2)) }, keeper);
    expect(set.answer).toMatchObject({ ok: true, cluster: { wireguard: { address: "10.80.3.1" } } });
    expect(set.logs.join()).toContain("1 peer(s)");
    expect(set.logs.join()).not.toContain(KEY(2));
    const kept = await ask({ verb: "wireguardKeep", peers: named(peer(2)) }, keeper);
    expect(kept.answer).toMatchObject({ ok: true, cluster: { wireguard: { peers: [{ publicKey: KEY(2) }] } } });
    expect(kept.logs.join()).toContain("no peer but 1");
    expect(kept.logs.join()).not.toContain(KEY(2));
    const config = await ask({ verb: "clusterConfig", ...clusterSpec() }, keeper);
    expect(config.answer).toEqual({ ok: true, state: "restarting" });
    expect(config.logs.join()).not.toContain(ID);
    expect((await ask({ verb: "clusterLocal" }, keeper)).answer).toEqual({ ok: true, state: "restarting" });
    expect((await ask({ verb: "wireguardOff" }, keeper)).answer).toMatchObject({ ok: true, cluster: { wireguard: null } });
    expect((await ask({ verb: "stopCloudnet" }, keeper)).answer).toEqual({ ok: true, state: "stopping" });
    expect(m.stopped).toBe(1);
  });

  it("are refused by a helper without them", async () => {
    expect((await ask({ verb: "cluster" })).answer).toMatchObject({ ok: false });
  });
});

describe("the programs", () => {
  it("are called by their paths with a fixed argv, the key never in one", async () => {
    const sys = realWireguardSystem();
    await sys.linkAdd();
    await sys.syncConfig("/var/lib/aethera/cloudnet-helper/wireguard/apply.conf");
    await sys.setAddress("10.80.3.1");
    await sys.linkUp();
    await sys.fallbackRoute(RANGE, true);
    await sys.fallbackRoute(RANGE, false);
    await sys.allow({ kind: "endpoint", host: "203.0.113.2", port: 51820 });
    await sys.allow({ kind: "peer", address: "10.80.3.2", own: "10.80.3.1", ports: OPEN });
    await sys.unallow({ kind: "peer", address: "10.80.3.2", own: "10.80.3.1", ports: OPEN });
    await sys.linkDelete();
    await sys.stopCloudnet();
    const on = WIREGUARD_INTERFACE;
    expect(exec.calls.map((c) => `${c.file} ${c.args.join(" ")}`)).toEqual([
      `/usr/bin/ip link add dev ${on} type wireguard`,
      `/usr/bin/wg syncconf ${on} /var/lib/aethera/cloudnet-helper/wireguard/apply.conf`,
      `/usr/bin/ip address replace 10.80.3.1/24 dev ${on}`,
      `/usr/bin/ip link set dev ${on} mtu 1420 up`,
      "/usr/bin/ip route replace unreachable 10.80.3.0/24 metric 4294967294",
      "/usr/bin/ip route delete unreachable 10.80.3.0/24 metric 4294967294",
      "/usr/sbin/ufw allow proto udp from 203.0.113.2 to any port 51820 comment aethera-wireguard",
      `/usr/sbin/ufw allow in on ${on} proto tcp from 10.80.3.2 to 10.80.3.1 port ${OPEN} comment aethera-cluster`,
      `/usr/sbin/ufw delete allow in on ${on} proto tcp from 10.80.3.2 to 10.80.3.1 port ${OPEN}`,
      `/usr/bin/ip link delete dev ${on}`,
      "/usr/bin/systemctl disable --now --no-block cloudnet.service",
    ]);
    for (const call of exec.calls) expect(call.options.shell).toBeUndefined();
  });

  it("are not called with anything but plain addresses", async () => {
    const sys = realWireguardSystem();
    for (const host of ["any", "0.0.0.0", "203.0.113.0/24", "x; sh", "2001:DB8::1"]) {
      await expect(sys.allow({ kind: "endpoint", host, port: 51820 }), host).rejects.toThrow();
    }
    await expect(sys.allow({ kind: "endpoint", host: "203.0.113.2", port: 0 })).rejects.toThrow();
    await expect(sys.allow({ kind: "peer", address: "any", own: "10.80.3.1", ports: OPEN })).rejects.toThrow();
    await expect(sys.allow({ kind: "peer", address: "10.80.3.2", own: "0.0.0.0/0", ports: OPEN })).rejects.toThrow();
    for (const ports of ["", "any", "22", "1:65535", "1023", "65536", "2000:1999", "1410 comment x", "1410,", Array(16).fill("2000").join(",")]) {
      await expect(sys.allow({ kind: "peer", address: "10.80.3.2", own: "10.80.3.1", ports }), ports).rejects.toThrow();
    }
    await expect(sys.setAddress("10.80.3.1/8")).rejects.toThrow();
    await expect(sys.fallbackRoute("0.0.0.0/0", true)).rejects.toThrow();
    expect(exec.calls).toEqual([]);
  });

  it("read the handshakes without the dump, whose first line is the private key", async () => {
    exec.out = `${KEY(2)}\t1700000000\n${KEY(3)}\t0\nnonsense\n`;
    expect(await realWireguardSystem().handshakes()).toEqual(
      new Map([
        [KEY(2), 1700000000],
        [KEY(3), 0],
      ]),
    );
    expect(exec.calls[0].args).toEqual(["show", WIREGUARD_INTERFACE, "latest-handshakes"]);
  });

  it.each([
    ["active\n", "active"],
    ["failed\n", "failed"],
    ["inactive\n", "inactive"],
    ["activating\n", "changing"],
  ])("read CloudNet's unit: %j is %s", async (out, state) => {
    exec.out = out;
    expect(await realWireguardSystem().cloudnetState()).toBe(state);
  });

  // As `ip -json -4 route show table all` writes them, shortened.
  const ROUTE_TABLE = JSON.stringify([
    { dst: "default", gateway: "10.64.5.1", dev: "eth0", protocol: "dhcp", metric: 100, flags: [] },
    { dst: "10.5.0.0/16", gateway: "10.64.5.3", dev: "eth0", table: "220", flags: [] },
    { dst: "192.168.0.0/24", via: { family: "inet", host: "10.64.5.2" }, dev: "eth0", flags: [] },
    { dst: "198.51.100.0/24", via: { family: "inet6", host: "fe80::1" }, dev: "eth0", flags: [] },
    { dst: "198.18.0.0/15", nexthops: [{ gateway: "10.64.5.4", dev: "eth0", weight: 1, flags: [] }, { dev: "eth1", weight: 1, flags: [] }], flags: [] },
    { dst: "172.17.0.0/16", dev: "docker0", scope: "link", prefsrc: "172.17.0.1", flags: [] },
    { type: "local", dst: "10.64.5.7", dev: "eth0", table: "local", flags: [] },
    { dst: "10.80.3.0/24", dev: "aethera0", scope: "link", flags: [] },
    // The helper's fallback, and somebody else's unreachable net.
    { type: "unreachable", dst: "10.80.3.0/24", dev: "lo", metric: 4294967294, flags: [] },
    { type: "unreachable", dst: "10.75.0.0/16", dev: "lo", flags: [] },
    { type: "unreachable", dst: "default", dev: "lo", table: "51", metric: 4294967295, flags: [] },
  ]);
  const ARP_HEAD = "IP address       HW type     Flags       HW address            Mask     Device";
  const ARP_TABLE = [
    ARP_HEAD,
    "10.64.9.9        0x1         0x2         52:54:00:12:35:02     *        eth0",
    "10.64.9.10       0x1         0x6         52:54:00:12:35:03     *        eth0",
    "10.64.9.11       0x1         0x0         00:00:00:00:00:00     *        eth0",
    "10.80.3.2        0x1         0x2         52:54:00:12:35:04     *        aethera0",
    "",
  ].join("\n");
  const missing = (file: string) => Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
  const nic = (address: string, prefix: number) => ({ address, cidr: `${address}/${prefix}`, family: "IPv4" }) as os.NetworkInterfaceInfo;
  const computer = (files: Record<string, string | Error> = {}, nics: Record<string, os.NetworkInterfaceInfo[]> = {}) => {
    const all: Record<string, string | Error> = { routes: "[]", "/proc/net/arp": ARP_HEAD, ...files };
    const read = async (file: string) => {
      const text = all[file] ?? missing(file);
      if (text instanceof Error) throw text;
      return text;
    };
    const write = async (file: string, text: string) => void (all[file] = text);
    return { interfaces: () => nics, routes: () => read("routes"), read, write };
  };

  it.each([["15\n", "8"], ["9\n", "8"], ["8\n", "8\n"], ["5\n", "5\n"]])("make a machine that tries a silent connection %j times try it %j times", async (before, after) => {
    const there = computer({ "/proc/sys/net/ipv4/tcp_retries2": before });
    await realWireguardSystem(there).giveUpSooner();
    expect(await there.read("/proc/sys/net/ipv4/tcp_retries2")).toBe(after);
  });

  it("read the machine's routes of every table with every gateway, the default one's too, without the cluster's own", async () => {
    expect(routedNetworks(ROUTE_TABLE, "aethera0")).toEqual([
      "10.64.5.1/32",
      "10.5.0.0/16",
      "10.64.5.3/32",
      "192.168.0.0/24",
      "10.64.5.2/32",
      "198.51.100.0/24",
      "198.18.0.0/15",
      "10.64.5.4/32",
      "172.17.0.0/16",
      "10.64.5.7/32",
      "10.75.0.0/16",
    ]);
    exec.out = ROUTE_TABLE;
    // What else it reads there is not on every machine the tests run on.
    await realWireguardSystem().usedNetworks().catch(() => {});
    expect(exec.calls.map((c) => [c.file, ...c.args])).toEqual([["/usr/bin/ip", "-json", "-4", "route", "show", "table", "all"]]);
    // A machine with hundreds of Docker's networks prints more than other programs may.
    expect(exec.calls[0].options.maxBuffer).toBeGreaterThanOrEqual(2 ** 20);
  });

  it("read the neighbours that answered, and the name servers", () => {
    expect(neighbours(ARP_TABLE, "aethera0")).toEqual(["10.64.9.9/32", "10.64.9.10/32"]);
    const conf = "# nameserver 10.1.1.1\nsearch example.org\nnameserver 10.64.7.53\n nameserver  fe80::1%eth0\nnameserver 127.0.0.53 # x\n";
    expect(resolvers(conf)).toEqual(["10.64.7.53/32", "127.0.0.53/32"]);
  });

  it("know every address the machine talks to, also one only its default route leads to", async () => {
    const files = {
      routes: ROUTE_TABLE,
      "/proc/net/arp": ARP_TABLE,
      "/etc/resolv.conf": "nameserver 127.0.0.53\n",
      "/run/systemd/resolve/resolv.conf": "nameserver 10.64.7.53\n",
    };
    const nics = { eth0: [nic("10.64.5.7", 32)], ppp0: [nic("10.64.6.6", 32)], aethera0: [nic("10.80.3.1", 24)] };
    const used = await usedBy(computer(files, nics), "aethera0");
    for (const [what, address, range] of [
      ["its own address", "10.64.5.7/32", "10.64.5.0/24"],
      ["a point-to-point address", "10.64.6.6/32", "10.64.6.0/24"],
      ["the default route's gateway", "10.64.5.1/32", "10.64.5.0/24"],
      ["a name server behind resolved", "10.64.7.53/32", "10.64.7.0/24"],
      ["a neighbour", "10.64.9.9/32", "10.64.9.0/24"],
    ]) {
      expect(used, what).toContain(address);
      expect(rangeTaken(range, used), what).toBe(true);
    }
    expect(rangeTaken("10.64.8.0/24", used)).toBe(false);
    // The cluster's own range is not in its own way.
    expect(rangeTaken(RANGE, used)).toBe(false);
    expect(await realWireguardSystem(computer(files, nics)).usedNetworks()).toEqual(used);
  });

  it("name every network, however many there are", async () => {
    const nics = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`br${i}`, [nic(`10.${64 + Math.floor(i / 250)}.${i % 250}.1`, 24)]]));
    const used = await realWireguardSystem(computer({}, nics)).usedNetworks();
    expect(used).toContain("10.65.49.0/24");
    expect(used).toHaveLength(600);
  });

  it.each([
    ["the routes", "routes"],
    ["the neighbours", "/proc/net/arp"],
    ["the resolv.conf", "/etc/resolv.conf"],
  ])("take nothing for empty that cannot be read: %s", async (_what, file) => {
    const denied = Object.assign(new Error(`EACCES: ${file}`), { code: "EACCES" });
    await expect(usedBy(computer({ [file]: denied }), "aethera0")).rejects.toThrow(/EACCES/);
    // No table at all is not an empty one either; only a resolv.conf may be missing.
    if (file === "routes") {
      for (const odd of ["", "{}", "null"]) await expect(usedBy(computer({ routes: odd }), "aethera0"), odd).rejects.toThrow(/not a list/);
      for (const odd of ['[{"dev":"eth0"}]', '[{"dst":"10/8"}]', '[{"dst":"10.0.0.0/zz"}]', "[7]"]) {
        await expect(usedBy(computer({ routes: odd }), "aethera0"), odd).rejects.toThrow(/route to no network/);
      }
    } else if (file.startsWith("/proc")) {
      await expect(usedBy(computer({ [file]: missing(file) }), "aethera0")).rejects.toThrow(/ENOENT/);
      await expect(usedBy(computer({ [file]: "" }), "aethera0")).rejects.toThrow(/not the kernel's table/);
      await expect(usedBy(computer({ [file]: `${ARP_HEAD}\nnonsense\n` }), "aethera0")).rejects.toThrow(/has a line/);
    } else {
      await expect(usedBy(computer({ [file]: "nameserver 10.064.7.53\n" }), "aethera0")).rejects.toThrow(/no plain address/);
      expect(await usedBy(computer(), "aethera0")).toEqual([]);
    }
  });
});

describe("what a peer may reach on a node", () => {
  it("is CloudNet's node port and the ports of its services, and none that is something else's", () => {
    expect(peerPorts(PORTS)).toEqual([OPEN]);
    expect(peerPorts({ ...PORTS, sshPorts: [22, 50022], restPort: 44955 })).toEqual(["1410,44956:50021,50023:51819,51821:65535"]);
    expect(peerPorts({ ...PORTS, servicePorts: [30000, 30002], sshPorts: [30001], nodePort: 30000 })).toEqual(["30000,30002"]);
    const open = (ports: string, port: number) =>
      ports.split(",").some((one) => {
        const [from, to = from] = one.split(":").map(Number);
        return port >= from && port <= to;
      });
    const many = { ...PORTS, sshPorts: [22, ...Array.from({ length: 15 }, (_, i) => 45000 + i * 10)] };
    const rules = peerPorts(many);
    // More than one rule takes: each is one the kernel takes.
    expect(rules.length).toBeGreaterThan(1);
    for (const rule of rules) {
      expect(rule.split(",").reduce((n, one) => n + (one.includes(":") ? 2 : 1), 0)).toBeLessThanOrEqual(15);
    }
    for (const never of [...many.sshPorts, 2812, 51820, 1, 1023, 25565]) expect(rules.some((rule) => open(rule, never)), String(never)).toBe(false);
    for (const service of [1410, 44955, 45001, 45141, 65535]) expect(rules.some((rule) => open(rule, service)), String(service)).toBe(true);
  });

  it("is never said by a request: the verb has no field for it", () => {
    const line = JSON.stringify({ verb: "wireguard", ...spec(peer(2)), open: ["1:65535"] });
    expect(() => parseHelperRequest(line)).toThrow();
  });
});
