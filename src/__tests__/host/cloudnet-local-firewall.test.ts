import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { clusterRules, elementOf, localFirewall, withLocalFirewall } from "@/host/cloudnet/helper/local-firewall";
import type { PeerRule, WireguardSystem } from "@/host/cloudnet/helper/wireguard-system";

// Who of a cluster gets in on the panel's own machine (#64): root's helper
// fills the sets of the install's own rules, and touches no firewall there.

const endpoint = (host: string, port = 51820): PeerRule => ({ kind: "endpoint", host, port });
const peer = (n: number, ports = "1410,44955:45954"): PeerRule => ({ kind: "peer", address: `10.80.3.${n}`, own: "10.80.3.1", ports });
const EMPTY = ["port", "from4", "from6", "peers"].map((one) => `flush set inet aethera_cloudnet cluster_${one}`);

let dir: string;
let loaded: string[];
let fail: boolean;
const file = () => path.join(dir, "firewall", "cluster.nft");
const written = async () => (await readFile(file(), "utf-8")).split("\n").filter((one) => one && !one.startsWith("#"));
const nft = async (name: string) => {
  if (fail) throw new Error("nft failed");
  loaded.push(await readFile(name, "utf-8"));
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-local-fw-"));
  loaded = [];
  fail = false;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("the other nodes of a node on the panel's machine", () => {
  it("get WireGuard's port by their address, and CloudNet's ports by their address in the cluster, and nothing is said of ports", async () => {
    const { allow } = localFirewall(dir, nft);
    for (const rule of [endpoint("203.0.113.2"), endpoint("2001:db8::3"), peer(2), peer(3)]) await allow(rule);
    expect(await written()).toEqual([
      ...EMPTY,
      "add element inet aethera_cloudnet cluster_port { 51820 }",
      "add element inet aethera_cloudnet cluster_from4 { 203.0.113.2 } # 51820",
      "add element inet aethera_cloudnet cluster_from6 { 2001:db8::3 } # 51820",
      // The ports are the install's rules' own: here they are a note.
      "add element inet aethera_cloudnet cluster_peers { 10.80.3.2 . 10.80.3.1 } # 1410,44955:45954",
      "add element inet aethera_cloudnet cluster_peers { 10.80.3.3 . 10.80.3.1 } # 1410,44955:45954",
    ]);
    // What is loaded is what stays for the next load of the rules.
    expect(loaded.at(-1)).toBe(await readFile(file(), "utf-8"));
    if (process.platform !== "win32") {
      expect((await stat(file())).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(file()))).mode & 0o777).toBe(0o700);
    }
  });

  it("go one by one, and with the last of them WireGuard's port", async () => {
    const { allow, unallow } = localFirewall(dir, nft);
    for (const rule of [endpoint("203.0.113.2"), peer(2), endpoint("203.0.113.3"), peer(3)]) await allow(rule);
    await unallow(endpoint("203.0.113.2"));
    await unallow(peer(2));
    expect((await written()).join("\n")).not.toMatch(/203\.0\.113\.2\b|10\.80\.3\.2\b/);
    expect((await written()).join("\n")).toContain("cluster_port { 51820 }");
    await unallow(endpoint("203.0.113.3"));
    await unallow(peer(3));
    expect(await written()).toEqual(EMPTY);
    expect(loaded.at(-1)).toBe(clusterRules([]));
  });

  it("are the same when let in twice, and one that was never in goes without a word", async () => {
    const { allow, unallow } = localFirewall(dir, nft);
    await allow(peer(2));
    const once = await written();
    await allow(peer(2));
    expect(await written()).toEqual(once);
    await unallow(peer(9));
    expect(await written()).toEqual(once);
    // Also on a machine whose rules are gone: there is nothing to take away.
    fail = true;
    await expect(unallow(peer(9))).resolves.toBeUndefined();
  });

  it("are not let in by a later load when nft refused them now, and one it could not shut out is not called gone", async () => {
    const { allow, unallow } = localFirewall(dir, nft);
    await allow(peer(2));
    const before = await written();
    fail = true;
    await expect(allow(peer(3))).rejects.toThrow("nft failed");
    expect(await written()).toEqual(before);
    await expect(unallow(peer(2))).rejects.toThrow("nft failed");
    // The next load leaves it out.
    expect(await written()).toEqual(EMPTY);
  });

  it("are addresses, and nothing that ends a line or a set", () => {
    for (const bad of [
      { kind: "endpoint", host: "203.0.113.2 }; flush ruleset; {", port: 51820 },
      { kind: "endpoint", host: "example.com", port: 51820 },
      { kind: "endpoint", host: "203.0.113.2/8", port: 51820 },
      { kind: "endpoint", host: "0.0.0.0/0", port: 51820 },
      { kind: "endpoint", host: "203.0.113.2", port: 0 },
      { kind: "endpoint", host: "203.0.113.2", port: "51820 }" },
      { kind: "peer", address: "10.80.3.0/24", own: "10.80.3.1", ports: "1410" },
      { kind: "peer", address: "10.80.3.2", own: "10.80.3.1\n", ports: "1410" },
      { kind: "peer", address: "10.80.3.2", own: "10.80.3.1", ports: "1410\nflush ruleset" },
    ] as unknown as PeerRule[]) {
      expect(() => elementOf(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it.skipIf(process.platform === "win32")("are not taken from a file others may write", async () => {
    const { allow } = localFirewall(dir, nft);
    await allow(peer(2));
    await chmod(file(), 0o666);
    await expect(allow(peer(3))).rejects.toThrow(/not the helper's own/);
  });

  it("have no line read back that is not one of the helper's", async () => {
    const { allow } = localFirewall(dir, nft);
    await allow(peer(2));
    await writeFile(file(), `${await readFile(file(), "utf-8")}flush ruleset\nadd element inet filter x { 1.2.3.4 } # 1\n`, { mode: 0o600 });
    await allow(peer(3));
    expect((await written()).join("\n")).not.toMatch(/flush ruleset|inet filter/);
  });

  it("are kept there on that machine alone: on any other they are ufw's, as before", async () => {
    let here = true;
    const ufw = { allow: vi.fn(async () => {}), unallow: vi.fn(async () => {}), linkUp: async () => {} } as unknown as WireguardSystem;
    const system = withLocalFirewall(ufw, dir, async () => here, localFirewall(dir, nft));
    await system.allow(peer(2));
    await system.unallow(peer(2));
    expect(loaded).toHaveLength(2);
    expect(ufw.allow).not.toHaveBeenCalled();
    here = false;
    await system.allow(peer(2));
    await system.unallow(peer(2));
    expect(loaded).toHaveLength(2);
    expect(ufw.allow).toHaveBeenCalledExactlyOnceWith(peer(2));
    expect(ufw.unallow).toHaveBeenCalledExactlyOnceWith(peer(2));
    expect(system.linkUp).toBe(ufw.linkUp);
  });
});
