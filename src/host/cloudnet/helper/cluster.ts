import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../../errors";
import { writeWhole } from "../../local/write-whole";
import { list, object, ProtocolError, whole } from "../../protocol/check";
import {
  parseWireguardSpec,
  rangeTaken,
  SERVICE_PORTS,
  USED_RANGES_MAX,
  usedOfBlocks,
  WIREGUARD_KEY,
  type ClusterConfigSpec,
  type ClusterStatus,
  type PeerName,
  type WireguardSpec,
} from "../../protocol/cluster";
import { CLUSTER_FILE, CLUSTER_FOLDER, readClusterFile, type ClusterFile } from "../cluster-file";
import { readSmall, type CloudnetConfig } from "../config";
import { takeLock } from "./lock";
import { HELPER_RUNTIME_MAX_MS } from "./request";
import { RULE_PORTS_MAX, type PeerRule, type WireguardSystem } from "./wireguard-system";

/**
 * A cluster's part of the root helper (#63): the node's WireGuard key, its
 * peers, the firewall rules that let them in, and what CloudNet's config is
 * set to at its next start. Its files, root's alone:
 *
 *   <state>/wireguard/private.key   0600, made here and read here: no answer,
 *                                   no log and no argv ever holds it
 *   <state>/wireguard/state.json    0600, the peers that hold, and those a
 *                                   change under way is putting in place
 *   <state>/cluster/cluster.json    0640 root:cloudnet (cluster-file.ts)
 *
 * What someone who has taken over the runner or the panel gets from it.
 * Neither is trusted: each field is checked here again, and none is free
 * text. At most 15 peers, each with one address of one private /24 (in
 * CLUSTER_BLOCKS) that shares no address with any net this machine is in or
 * has a route to, in any table, nor with its gateways, name servers and
 * neighbours. So such a person can let a machine of theirs reach, over TCP,
 * CloudNet's node port and the ports of its services at this node's address
 * in that net (peerPorts, from root's config), and nothing more than
 * everyone can: SSH and the proxy where ufw lets all in, never REST.
 * They can open UDP 51820 to addresses they choose, on which WireGuard
 * answers nobody without a key it knows. They can stop CloudNet, as they
 * could before. They cannot have the private key, route any other address
 * (the internet, another network's range, this machine's own nets) into the
 * tunnel, name a program, or open another port. That person ran CloudNet
 * already: the relay is CloudNet admin (protocol/cloudnet.ts).
 *
 * What the machine cannot tell is what lies behind its default route alone,
 * or goes into IPsec by a policy without a route: a private host there that
 * has an address of the /24 chosen is reached no more, its peer is instead.
 *
 * A change of the peers is all or nothing. The wanted state goes to disk
 * first, then the new rules, the interface, and the old rules' end; if a
 * step fails, what held before is put back. A helper that was killed half
 * way leaves its wish in `next`, and the change after it clears up.
 *
 * Ending the peers of machines that were lost or taken over (`keep`) is the
 * one change that is never taken back: it lets nobody in, so half of it is
 * better than none, and it is asked for again until it went through.
 */

export const WIREGUARD_FOLDER = "wireguard";
const KEY_FILE = "private.key";
const STATE_FILE = "state.json";
const APPLY_FILE = "apply.conf";
const LOCK_FILE = "cluster.lock";
const LOCK_WAIT_MS = 10_000;
/** 15 peers are about 3 KiB, twice. */
const STATE_MAX_BYTES = 32 * 1024;
/** Often enough for a NAT between two nodes to keep its way open. */
const KEEPALIVE_SECONDS = 25;

/** Peers, with the ports their rules were made with: the config may say others by the next change. */
interface Placed {
  spec: WireguardSpec;
  /** WireGuard's own. */
  port: number;
  /** What a peer may reach here, one entry for each rule (peerPorts). */
  open: string[];
}

interface State {
  current: Placed | null;
  /** Wanted by a change that has not ended; `undefined` when there is none. */
  next?: Placed | null;
}

/** The ports of root's config that a cluster's rules are made of. */
export type ClusterPorts = Pick<CloudnetConfig, "wireguardPort" | "nodePort" | "restPort" | "sshPorts" | "servicePorts">;

export interface ClusterDeps {
  /** The helper's state folder. */
  dir: string;
  system: WireguardSystem;
  /** Restarts CloudNet (system.ts); not waited for. */
  restartCloudnet: () => Promise<void>;
  lockWaitMs?: number;
  now?: () => number;
}

const refused = (message: string) => new HostError("REFUSED", message);

const said = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The TCP ports a peer may reach at this node's address, as ufw takes them,
 * one entry for each rule: CloudNet's node port, and those its services
 * listen on, without any of SSH's, CloudNet's REST port and WireGuard's own,
 * also where they lie between them.
 */
export function peerPorts(c: ClusterPorts): string[] {
  const [first, last] = c.servicePorts ?? SERVICE_PORTS;
  const apart = [...new Set([...c.sshPorts, c.restPort, c.wireguardPort, c.nodePort])].sort((a, b) => a - b);
  const parts = [String(c.nodePort)];
  let from = first;
  for (const port of [...apart, last + 1]) {
    if (port < from || port > last + 1) continue;
    if (port - 1 >= from) parts.push(port - 1 === from ? String(from) : `${from}:${port - 1}`);
    from = port + 1;
  }
  const rules: string[][] = [[]];
  let count = 0;
  for (const part of parts) {
    const takes = part.includes(":") ? 2 : 1;
    if (count + takes > RULE_PORTS_MAX) {
      rules.push([]);
      count = 0;
    }
    rules[rules.length - 1].push(part);
    count += takes;
  }
  return rules.map((rule) => rule.join(","));
}

/** The rules the peers need: each one's endpoint on WireGuard's port, and its address inside for the ports a peer may reach. */
export function rulesOf(placed: Placed | null): PeerRule[] {
  if (!placed) return [];
  const { spec, port, open } = placed;
  // Two nodes behind one address share its endpoint rule.
  const hosts = [...new Set(spec.peers.map((p) => p.host))];
  return [
    ...hosts.map((host): PeerRule => ({ kind: "endpoint", host, port })),
    ...spec.peers.flatMap((p) =>
      open.map((ports): PeerRule => ({ kind: "peer", address: p.address, own: spec.address, ports })),
    ),
  ];
}

const ruleKey = (rule: PeerRule) => JSON.stringify(rule);

function without(rules: PeerRule[], others: PeerRule[]): PeerRule[] {
  const keys = new Set(others.map(ruleKey));
  return rules.filter((rule) => !keys.has(ruleKey(rule)));
}

/**
 * WireGuard's configuration of `spec`, as `wg syncconf` reads it. Every
 * value was checked in full (parseWireguardSpec), the key was made here, and
 * AllowedIPs is one address: what a peer may send from, and all that is sent
 * to it.
 */
export function wireguardConfig(spec: WireguardSpec, privateKey: string, port: number): string {
  const endpoint = (host: string, at: number) => (host.includes(":") ? `[${host}]:${at}` : `${host}:${at}`);
  return [
    "[Interface]",
    `PrivateKey = ${privateKey}`,
    `ListenPort = ${port}`,
    ...spec.peers.flatMap((p) => [
      "",
      "[Peer]",
      `PublicKey = ${p.publicKey}`,
      `Endpoint = ${endpoint(p.host, p.port)}`,
      `AllowedIPs = ${p.address}/32`,
      `PersistentKeepalive = ${KEEPALIVE_SECONDS}`,
    ]),
    "",
  ].join("\n");
}

const fromBase64Url = (text: string) => Buffer.from(text, "base64url").toString("base64");
const toBase64Url = (text: string) => Buffer.from(text, "base64").toString("base64url");

function makeKey(): string {
  const { privateKey } = generateKeyPairSync("x25519");
  return fromBase64Url(privateKey.export({ format: "jwk" }).d!);
}

/** The public key of a private one, both as WireGuard writes them. */
export function publicKeyOf(privateKey: string): string {
  // PKCS#8 of an X25519 key is this prefix and the 32 bytes.
  const der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(toBase64Url(privateKey), "base64url")]);
  const key = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
  return fromBase64Url(key.export({ format: "jwk" }).x!);
}

const CHECKS_OWNERS = process.platform !== "win32";

/** A file of root's own in the helper's folder; null when it is not there. */
async function readOwn(file: string, max: number): Promise<string | null> {
  let read;
  try {
    read = await readSmall(file, max);
  } catch (err) {
    if (said(err).includes("(ENOENT)")) return null;
    throw err;
  }
  if (CHECKS_OWNERS && (read.mode & 0o077 || read.uid !== process.getuid?.())) {
    throw new Error(`${file} is not the helper's own (mode ${read.mode.toString(8)})`);
  }
  return read.text;
}

export class ClusterKeeper {
  private readonly folder: string;
  private readonly configDir: string;

  constructor(private readonly d: ClusterDeps) {
    this.folder = path.join(d.dir, WIREGUARD_FOLDER);
    this.configDir = path.join(d.dir, CLUSTER_FOLDER);
  }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    const release = await takeLock(path.join(this.folder, LOCK_FILE), {
      waitMs: this.d.lockWaitMs ?? LOCK_WAIT_MS,
      staleMs: HELPER_RUNTIME_MAX_MS,
      what: "The cluster's lock",
      busy: () => new Error("Another request to the CloudNet helper is changing the cluster: try again in a minute"),
    });
    try {
      return await work();
    } finally {
      await release();
    }
  }

  /** The node's private key, made at the first ask. */
  private async privateKey(): Promise<string> {
    const text = await readOwn(path.join(this.folder, KEY_FILE), 64);
    if (text !== null) {
      const key = text.trim();
      if (!WIREGUARD_KEY.test(key)) throw new Error("The node's WireGuard key is not one");
      return key;
    }
    const key = makeKey();
    await writeWhole(this.folder, KEY_FILE, `${key}\n`);
    return key;
  }

  private async state(): Promise<State> {
    const text = await readOwn(path.join(this.folder, STATE_FILE), STATE_MAX_BYTES);
    if (text === null) return { current: null };
    try {
      const o = object(JSON.parse(text), ["current"], ["next"]);
      const placed = (value: unknown): Placed | null => {
        if (value === null) return null;
        const p = object(value, ["spec", "port", "open"]);
        const open = list(p.open, 16, "rules").map((one) => (typeof one === "string" ? one : ""));
        return { spec: parseWireguardSpec(p.spec), port: whole(p.port, 1, 65535, "a port"), open };
      };
      return { current: placed(o.current), ...("next" in o ? { next: placed(o.next) } : {}) };
    } catch (err) {
      throw new Error(`The helper's WireGuard state is not one it wrote: ${err instanceof ProtocolError ? err.message : "Not JSON"}`);
    }
  }

  private async save(state: State): Promise<void> {
    await writeWhole(this.folder, STATE_FILE, `${JSON.stringify(state)}\n`);
  }

  async status(): Promise<ClusterStatus> {
    return this.locked(() => this.read());
  }

  private async read(): Promise<ClusterStatus> {
    const [key, state, file] = [await this.privateKey(), await this.state(), await readClusterFile(this.configDir)];
    const { system } = this.d;
    let wireguard: ClusterStatus["wireguard"] = null;
    if (state.current) {
      const { spec } = state.current;
      const up = (await system.linkExists()) && system.interfaceAddresses().includes(spec.address);
      const seen = up ? await system.handshakes() : new Map<string, number>();
      const now = Math.floor((this.d.now?.() ?? Date.now()) / 1000);
      wireguard = {
        address: spec.address,
        range: spec.range,
        up,
        peers: spec.peers.map((p) => {
          const at = seen.get(p.publicKey) ?? 0;
          return { ...p, handshakeSeconds: at > 0 ? Math.max(0, now - at) : null };
        }),
      };
    }
    return {
      publicKey: publicKeyOf(key),
      cloudnet: await system.cloudnetState(),
      wireguard,
      // Without the cluster's id: the panel has it, and no page needs it.
      config: file?.mode === "cluster" ? { mode: "cluster", self: file.self, nodes: file.nodes } : { mode: "local" },
      // Only what a range could meet, and only here cut to what an answer holds: the check below sees it whole.
      used: usedOfBlocks(await system.usedNetworks()).slice(0, USED_RANGES_MAX),
    };
  }

  /** Puts `spec`'s peers in place of those before, or takes WireGuard away (null). */
  async wireguard(spec: WireguardSpec | null, c: ClusterPorts): Promise<ClusterStatus> {
    return this.locked(async () => {
      const key = await this.privateKey();
      const { system } = this.d;
      const { current, next: left } = await this.state();
      const file = await readClusterFile(this.configDir);
      if (file?.mode === "cluster" && file.address !== spec?.address) {
        // Off is fine once CloudNet is stopped, as on a node that was removed.
        const stopped = spec === null && ["inactive", "failed"].includes(await system.cloudnetState());
        if (!stopped) throw refused("CloudNet listens at this node's address in the cluster: its config comes first");
        // Started by hand after that, it is alone on 127.0.0.1.
        await this.writeConfig({ mode: "local" });
      }
      if (spec) {
        if (spec.peers.some((p) => p.publicKey === publicKeyOf(key))) throw refused("A peer has this node's own key");
        // The range it has was checked when it came: taking a peer away never fails over a net that is new here.
        if (spec.range !== current?.spec.range && rangeTaken(spec.range, await system.usedNetworks())) {
          throw new HostError("RANGE_TAKEN", `${spec.range} is in a network this machine uses already`);
        }
      }
      const wish: Placed | null = spec && { spec, port: c.wireguardPort, open: peerPorts(c) };
      await this.save({ current, next: wish });
      const want = rulesOf(wish);
      const had = rulesOf(current);
      const perhaps = rulesOf(left ?? null);
      try {
        // After a change that was cut short no rule is sure to be there.
        for (const rule of left === undefined ? without(want, had) : want) await system.allow(rule);
        await this.putInterface(wish, key, [current, left]);
        for (const rule of without([...had, ...without(perhaps, had)], want)) await system.unallow(rule);
        await this.save({ current: wish });
      } catch (err) {
        try {
          for (const rule of had) await system.allow(rule);
          await this.putInterface(current, key, [wish, left]);
          for (const rule of without([...want, ...without(perhaps, want)], had)) await system.unallow(rule);
          await this.save({ current });
        } catch (undo) {
          throw new Error(`WireGuard could not be set up: ${said(err)}. Putting back what was there failed too: ${said(undo)}`);
        }
        throw new Error(`WireGuard could not be set up, and is as it was: ${said(err)}`);
      }
      return this.read();
    });
  }

  /**
   * Ends every peer that is none of `named`, which it must be by its key and
   * its address: no packet of it arrives any more, also after a start of the
   * machine. CloudNet runs on where it listens. It goes by what is there and
   * not by whom to end, so what an earlier change left behind ends as well.
   */
  async keep(named: readonly PeerName[]): Promise<ClusterStatus> {
    return this.locked(async () => {
      const key = await this.privateKey();
      const { system } = this.d;
      const { current, next: left } = await this.state();
      const rest: Placed | null = current && {
        ...current,
        spec: {
          ...current.spec,
          peers: current.spec.peers.filter((p) => named.some((one) => one.publicKey === p.publicKey && one.address === p.address)),
        },
      };
      const had = rulesOf(current);
      const want = rulesOf(rest);
      if (left !== undefined) {
        // Those a change that was cut short let in go first: the state has no room for them and for those of now.
        await this.putInterface(rest, key, [left]);
        for (const rule of without(rulesOf(left), had)) await system.unallow(rule);
      }
      if (left !== undefined || rest?.spec.peers.length !== current?.spec.peers.length) {
        // From here on no start of the machine brings them back, and `next` still says whose rules are to go.
        await this.save({ current: rest, next: current });
        await this.putInterface(rest, key, []);
        for (const rule of without(had, want)) await system.unallow(rule);
        if (left !== undefined) for (const rule of want) await system.allow(rule);
        await this.save({ current: rest });
      }
      const file = await readClusterFile(this.configDir);
      if (file?.mode === "cluster") {
        const nodes = file.nodes.filter((n) => rest?.spec.peers.some((p) => p.address === n.address));
        if (nodes.length < file.nodes.length) await this.writeConfig({ ...file, nodes });
      }
      return this.read();
    });
  }

  /**
   * The interface as `placed` has it, or none; every step can be done again.
   * The fallback routes of the ranges of `others` go, as they are no longer
   * the node's.
   */
  private async putInterface(placed: Placed | null, key: string, others: (Placed | null | undefined)[]): Promise<void> {
    const { system } = this.d;
    const there = await system.linkExists();
    const clear = async () => {
      const ranges = new Set(others.flatMap((one) => (one && one.spec.range !== placed?.spec.range ? [one.spec.range] : [])));
      // Gone already, or never set: nothing to take away.
      for (const range of ranges) await system.fallbackRoute(range, false).catch(() => {});
    };
    if (!placed) {
      if (there) await system.linkDelete();
      return clear();
    }
    const { spec, port } = placed;
    // First, so that nothing for the range ever leaves by the machine's own routes.
    await system.fallbackRoute(spec.range, true);
    const other = there && system.interfaceAddresses().some((one) => one !== spec.address);
    if (other) await system.linkDelete();
    if (!there || other) await system.linkAdd();
    await writeWhole(this.folder, APPLY_FILE, wireguardConfig(spec, key, port));
    try {
      await system.syncConfig(path.join(this.folder, APPLY_FILE));
    } finally {
      await unlink(path.join(this.folder, APPLY_FILE)).catch(() => {});
    }
    await system.setAddress(spec.address);
    await system.linkUp();
    // Without it all works, only a machine that is lost holds the others up for longer.
    await system.giveUpSooner().catch((err) => console.error(`[aethera-helper] A lost node will be noticed late: ${said(err)}`));
    await clear();
  }

  /** At boot, before CloudNet starts: the interface as it was. ufw keeps its own rules. */
  async up(): Promise<string> {
    return this.locked(async () => {
      const { current } = await this.state();
      if (!current) return "This node has no WireGuard peers.";
      await this.putInterface(current, await this.privateKey(), []);
      return `WireGuard is up: ${current.spec.address}, ${current.spec.peers.length} peer(s).`;
    });
  }

  /**
   * CloudNet's cluster from its next start on, and that start now if
   * `spec.restart`; null for CloudNet alone on 127.0.0.1 again, with a
   * restart. The listener's address is the one WireGuard has, never one of
   * the request, and every other node must be a peer.
   */
  async config(spec: ClusterConfigSpec | null): Promise<"restarting" | "saved"> {
    return this.locked(async () => {
      const before = await readClusterFile(this.configDir);
      let file: ClusterFile;
      if (spec) {
        const current = (await this.state()).current?.spec;
        if (!current) throw refused("This node has no WireGuard address yet");
        const { system } = this.d;
        if (!(await system.linkExists()) || !system.interfaceAddresses().includes(current.address)) {
          throw refused("WireGuard is not up on this node");
        }
        const peers = new Set(current.peers.map((p) => p.address));
        if (spec.nodes.some((n) => !peers.has(n.address))) throw refused("A node of the cluster is no WireGuard peer of this one");
        file = { mode: "cluster", clusterId: spec.clusterId, self: spec.self, address: current.address, nodes: spec.nodes };
      } else {
        // Never in a cluster: there is nothing to take back, and no reason to restart.
        if (!before) return "saved";
        file = { mode: "local" };
      }
      await this.writeConfig(file);
      if (spec && !spec.restart) return "saved";
      try {
        await this.d.restartCloudnet();
      } catch (err) {
        // CloudNet runs on as it was, and so does its config at the next start.
        if (before) await this.writeConfig(before);
        else await unlink(path.join(this.configDir, CLUSTER_FILE)).catch(() => {});
        throw err;
      }
      return "restarting";
    });
  }

  private async writeConfig(file: ClusterFile): Promise<void> {
    // The install made the folder root:cloudnet with its group bit set, so the file is CloudNet's to read.
    await writeWhole(this.configDir, CLUSTER_FILE, `${JSON.stringify(file)}\n`, { dir: 0o750, file: 0o640 });
  }

  async stop(): Promise<void> {
    await this.d.system.stopCloudnet();
  }
}
