import { mkdir } from "node:fs/promises";
import path from "node:path";
import { writeWhole } from "../../local/write-whole";
import { endpointHost, isIpv4 } from "../../protocol/cluster";
import { readSmall } from "../config";
import { run } from "./system";
import type { PeerRule, WireguardSystem } from "./wireguard-system";

/**
 * Who of a cluster gets in on the panel's own machine (#64). The firewall
 * there is its owner's, and the helper writes nothing into it. What lets the
 * other nodes in are the rules the install loaded (cloudnet.nft): they say
 * which ports, on which interface, and that all else on it is dropped. Who
 * may, they take from four sets, empty until the helper fills them here.
 *
 * So nothing a panel or a runner says can open more than those ports: an
 * order names addresses, and they go into the sets as addresses alone.
 *
 * The sets' elements are in root's own file, which the rules include at
 * their end: whoever loads the rules again (at boot, at a start of CloudNet,
 * every half minute) loads these with them.
 */

export const NFT = "/usr/sbin/nft";
export const FIREWALL_FOLDER = "firewall";
export const CLUSTER_RULES_FILE = "cluster.nft";
const TABLE = "inet aethera_cloudnet";
const SETS = ["cluster_port", "cluster_from4", "cluster_from6", "cluster_peers"];
const HEADER = "# Aethera: the other nodes of this node's network, from root's helper (#63).";
/** 15 peers have two lines each at most. */
const FILE_MAX_BYTES = 64 * 1024;
const LINE = /^add element inet aethera_cloudnet cluster_(?:from4|from6|peers) \{ [0-9a-f.: ]{3,90} \} # [0-9:,]{1,120}$/;
const CHECKS_OWNERS = process.platform !== "win32";

/** A rule's line. Its ports are a note: two rules that differ by them alone stay two lines. */
export function elementOf(rule: PeerRule): string {
  const line = (set: string, element: string, ports: string | number) => {
    const text = `add element ${TABLE} ${set} { ${element} } # ${ports}`;
    if (!LINE.test(text)) throw new Error("Not a rule of a cluster's");
    return text;
  };
  if (rule.kind === "peer") {
    if (!isIpv4(rule.address) || !isIpv4(rule.own)) throw new Error("Not an address");
    return line("cluster_peers", `${rule.address} . ${rule.own}`, rule.ports);
  }
  if (endpointHost(rule.host) !== rule.host) throw new Error("Not an endpoint's address");
  if (!Number.isSafeInteger(rule.port) || rule.port < 1 || rule.port > 65535) throw new Error("Not a port");
  return line(isIpv4(rule.host) ? "cluster_from4" : "cluster_from6", rule.host, rule.port);
}

/** The whole file for `lines`: the sets emptied and filled again, in the one step nft takes it in. */
export function clusterRules(lines: readonly string[]): string {
  const ports = new Set(lines.flatMap((one) => (one.includes(" cluster_from") ? [one.split(" # ")[1]] : [])));
  return [
    HEADER,
    ...SETS.map((set) => `flush set ${TABLE} ${set}`),
    ...[...ports].map((port) => `add element ${TABLE} cluster_port { ${port} }`),
    ...lines,
    "",
  ].join("\n");
}

/** `allow` and `unallow` of a cluster's rules, in the sets of the install's own rules. `dir` is the helper's folder. */
export function localFirewall(dir: string, nft: (file: string) => Promise<unknown> = (file) => run(NFT, ["-f", file])): Pick<WireguardSystem, "allow" | "unallow"> {
  const folder = path.join(dir, FIREWALL_FOLDER);
  const file = path.join(folder, CLUSTER_RULES_FILE);

  async function lines(): Promise<string[]> {
    let read;
    try {
      read = await readSmall(file, FILE_MAX_BYTES);
    } catch (err) {
      if (err instanceof Error && err.message.includes("(ENOENT)")) return [];
      throw err;
    }
    if (CHECKS_OWNERS && (read.mode & 0o077 || read.uid !== process.getuid?.())) throw new Error(`${file} is not the helper's own`);
    return read.text.split("\n").filter((one) => LINE.test(one));
  }

  async function put(next: readonly string[]): Promise<void> {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeWhole(folder, CLUSTER_RULES_FILE, clusterRules(next));
    await nft(file);
  }

  return {
    async allow(rule) {
      const before = await lines();
      const line = elementOf(rule);
      try {
        // Also one that is there: after a change that was cut short the kernel may not have it.
        await put(before.includes(line) ? before : [...before, line]);
      } catch (err) {
        // Not let in by the next load either.
        await writeWhole(folder, CLUSTER_RULES_FILE, clusterRules(before)).catch(() => {});
        throw err;
      }
    },
    async unallow(rule) {
      const before = await lines();
      const line = elementOf(rule);
      const there = before.includes(line);
      await put(before.filter((one) => one !== line)).catch((err: unknown) => {
        // It never came in, and no load of the rules brings it.
        if (there) throw err;
      });
    },
  };
}

/** `system`, with the rules of the peers kept here on a machine `isLocal` says is the panel's. Root's own config says so, asked each time. */
export function withLocalFirewall(system: WireguardSystem, dir: string, isLocal: () => Promise<boolean>, local = localFirewall(dir)): WireguardSystem {
  const here = async () => ((await isLocal()) ? local : system);
  return {
    ...system,
    allow: async (rule) => (await here()).allow(rule),
    unallow: async (rule) => (await here()).unallow(rule),
  };
}
