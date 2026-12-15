import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../../errors";
import { writeWhole } from "../../local/write-whole";
import { object, ProtocolError } from "../../protocol/check";
import {
  parseWireguardSpec,
  rangeTaken,
  WIREGUARD_KEY,
  type ClusterConfigSpec,
  type ClusterStatus,
  type WireguardSpec,
} from "../../protocol/cluster";
import { CLUSTER_FILE, CLUSTER_FOLDER, readClusterFile, type ClusterFile } from "../cluster-file";
import { readSmall, type CloudnetConfig } from "../config";
import { takeLock } from "./lock";
import { HELPER_RUNTIME_MAX_MS } from "./request";
import type { PeerRule, WireguardSystem } from "./wireguard-system";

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
 * text. At most 15 peers, each with one address of one /24 inside
 * 10.64.0.0/10, a /24 this machine does not use otherwise. So such a person
 * can let a machine of theirs talk to this node inside that net, where
 * CloudNet's listener is, and open UDP 51820 to addresses they choose, on
 * which WireGuard answers nobody without a key it knows. They can stop
 * CloudNet, as they could before. They cannot have the private key, route
 * any other address (the internet, another network's range, this machine's
 * own nets) into the tunnel, name a program, or open another port. That
 * person ran CloudNet already: the relay is CloudNet admin
 * (protocol/cloudnet.ts).
 *
 * A change of the peers is all or nothing. The wanted state goes to disk
 * first, then the new rules, the interface, and the old rules' end; if a
 * step fails, what held before is put back. A helper that was killed half
 * way leaves its wish in `next`, and the change after it clears up.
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

interface State {
  current: WireguardSpec | null;
  /** Wanted by a change that has not ended; `undefined` when there is none. */
  next?: WireguardSpec | null;
}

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

/** The rules the peers of `spec` need: each one's endpoint on WireGuard's port, and its address inside. */
export function rulesOf(spec: WireguardSpec | null, port: number): PeerRule[] {
  if (!spec) return [];
  // Two nodes behind one address share its endpoint rule.
  const hosts = [...new Set(spec.peers.map((p) => p.host))];
  return [
    ...hosts.map((host): PeerRule => ({ kind: "endpoint", host, port })),
    ...spec.peers.map((p): PeerRule => ({ kind: "peer", address: p.address, own: spec.address })),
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
      const spec = (value: unknown) => (value === null ? null : parseWireguardSpec(value));
      return { current: spec(o.current), ...("next" in o ? { next: spec(o.next) } : {}) };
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
      const spec = state.current;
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
      used: await system.usedNetworks(),
    };
  }

  /** Puts `spec`'s peers in place of those before, or takes WireGuard away (null). */
  async wireguard(spec: WireguardSpec | null, c: Pick<CloudnetConfig, "wireguardPort">): Promise<ClusterStatus> {
    return this.locked(async () => {
      const key = await this.privateKey();
      const { system } = this.d;
      const file = await readClusterFile(this.configDir);
      if (file?.mode === "cluster" && file.address !== spec?.address) {
        throw refused("CloudNet listens at this node's address in the cluster: its config comes first");
      }
      if (spec) {
        if (spec.peers.some((p) => p.publicKey === publicKeyOf(key))) throw refused("A peer has this node's own key");
        if (rangeTaken(spec.range, await system.usedNetworks())) {
          throw refused(`${spec.range} is in use on this machine already`);
        }
      }
      const { current, next: left } = await this.state();
      const port = c.wireguardPort;
      await this.save({ current, next: spec });
      const want = rulesOf(spec, port);
      const had = rulesOf(current, port);
      const perhaps = rulesOf(left ?? null, port);
      try {
        // After a change that was cut short no rule is sure to be there.
        for (const rule of left === undefined ? without(want, had) : want) await system.allow(rule);
        await this.putInterface(spec, key, port);
        for (const rule of without([...had, ...without(perhaps, had)], want)) await system.unallow(rule);
        await this.save({ current: spec });
      } catch (err) {
        try {
          for (const rule of had) await system.allow(rule);
          await this.putInterface(current, key, port);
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

  /** The interface as `spec` has it, or none; every step can be done again. */
  private async putInterface(spec: WireguardSpec | null, key: string, port: number): Promise<void> {
    const { system } = this.d;
    const there = await system.linkExists();
    if (!spec) {
      const before = (await this.state()).current ?? (await this.state()).next ?? null;
      if (there) await system.linkDelete();
      // Gone already, or never set: nothing to take away.
      if (before) await system.fallbackRoute(before.range, false).catch(() => {});
      return;
    }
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
  }

  /** At boot, before CloudNet starts: the interface as it was. ufw keeps its own rules. */
  async up(c: Pick<CloudnetConfig, "wireguardPort">): Promise<string> {
    return this.locked(async () => {
      const { current } = await this.state();
      if (!current) return "This node has no WireGuard peers.";
      await this.putInterface(current, await this.privateKey(), c.wireguardPort);
      return `WireGuard is up: ${current.address}, ${current.peers.length} peer(s).`;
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
        const { current } = await this.state();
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
