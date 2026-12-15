import os from "node:os";
import path from "node:path";
import { isIpv4, parseClusterConfigSpec, rangeTouches, CLUSTER_BLOCK, type ClusterConfigSpec, type ClusterMember } from "../protocol/cluster";
import { fail, object, ProtocolError } from "../protocol/check";
import { writeWhole } from "../local/write-whole";
import { loadCloudnetConfig, readSmall } from "./config";

/**
 * How CloudNet's own config gets its cluster (#63). CloudNet writes
 * config.json itself while it runs, so nobody else writes it then:
 *
 *   /var/lib/aethera/cloudnet-helper/cluster/cluster.json   root:cloudnet 0640
 *
 * is written by the root helper alone (helper/cluster.ts). At each start of
 * CloudNet its unit runs `aethera-runner cloudnet-config` first, as the user
 * `cloudnet`, which puts what stands there into config.json while CloudNet
 * is stopped. So the helper, which is root, never writes a file in a folder
 * of CloudNet's, and what the panel asked for holds after every restart. A
 * node that was never in a cluster has no such file, and nothing is run.
 *
 * In a cluster CloudNet's node listener is at the node's WireGuard address
 * and nowhere else: the address the helper set up, never one the panel
 * names. Its REST API stays on 127.0.0.1 (the REST module's own config).
 * ufw denies what comes in by default and lets the cluster's peers in on the
 * WireGuard interface alone, so the listener is not to be reached from
 * outside, not even between the two starts.
 */

export const CLUSTER_FOLDER = "cluster";
export const CLUSTER_FILE = "cluster.json";
/** CloudNet's config, in its folder. */
export const CLOUDNET_CONFIG_FILE = "config.json";
const CLUSTER_FILE_MAX_BYTES = 16 * 1024;
const CLOUDNET_CONFIG_MAX_BYTES = 1024 * 1024;
const LOOPBACK = "127.0.0.1";

export type ClusterFile =
  | { mode: "local" }
  | { mode: "cluster"; clusterId: string; self: string; address: string; nodes: ClusterMember[] };

export function parseClusterFile(value: unknown): ClusterFile {
  const mode = object(value, ["mode"], ["clusterId", "self", "address", "nodes"]).mode;
  if (mode === "local") {
    object(value, ["mode"]);
    return { mode };
  }
  if (mode !== "cluster") fail("Not a mode of CloudNet's config");
  const o = object(value, ["mode", "clusterId", "self", "address", "nodes"]);
  const spec: ClusterConfigSpec = parseClusterConfigSpec({ clusterId: o.clusterId, self: o.self, nodes: o.nodes, restart: false });
  if (!isIpv4(o.address) || !rangeTouches(CLUSTER_BLOCK, [`${o.address}/32`])) fail("Not an address of a network's range");
  if (spec.nodes.some((n) => n.address === o.address)) fail("An address is named twice");
  return { mode, clusterId: spec.clusterId, self: spec.self, address: o.address, nodes: spec.nodes };
}

/** The file in `dir`, or null when the node was never in a cluster. */
export async function readClusterFile(dir: string): Promise<ClusterFile | null> {
  const file = path.join(dir, CLUSTER_FILE);
  let text: string;
  try {
    text = (await readSmall(file, CLUSTER_FILE_MAX_BYTES)).text;
  } catch (err) {
    if (err instanceof Error && err.message.includes("(ENOENT)")) return null;
    throw err;
  }
  try {
    return parseClusterFile(JSON.parse(text));
  } catch (err) {
    throw new Error(`${file} is not one the helper wrote: ${err instanceof ProtocolError ? err.message : "Not JSON"}`);
  }
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * CloudNet's config `config` with the cluster of `cluster` in it: this
 * node's id and its one listener, the address its services listen at and
 * announce, who may connect, and the other nodes. The rest stays as it is.
 * A node of a cluster takes its tasks and groups from the node that started
 * first without asking on its console (forceInitialClusterDataSync): nobody
 * sits there.
 */
export function mergeCluster(config: unknown, cluster: ClusterFile, nodePort: number): Record<string, unknown> {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("CloudNet's config is not an object");
  const before = config as Record<string, unknown>;
  const identity = plainObject(before.identity);
  if (typeof identity.uniqueId !== "string" || identity.uniqueId === "") throw new Error("CloudNet's config names no node");
  const at = cluster.mode === "cluster" ? cluster.address : LOOPBACK;
  const nodes = cluster.mode === "cluster" ? cluster.nodes : [];
  return {
    ...before,
    identity: {
      ...identity,
      uniqueId: cluster.mode === "cluster" ? cluster.self : identity.uniqueId,
      listeners: [{ host: at, port: nodePort }],
    },
    hostAddress: at,
    ipWhitelist: [...new Set([LOOPBACK, at, ...nodes.map((n) => n.address)])],
    clusterConfig: {
      ...plainObject(before.clusterConfig),
      ...(cluster.mode === "cluster" ? { clusterId: cluster.clusterId } : {}),
      nodes: nodes.map((n) => ({ uniqueId: n.id, listeners: [{ host: n.address, port: nodePort }] })),
    },
    forceInitialClusterDataSync: cluster.mode === "cluster",
  };
}

function hasAddress(address: string): boolean {
  return Object.values(os.networkInterfaces()).some((entries) => entries?.some((one) => one.address === address));
}

/**
 * `aethera-runner cloudnet-config`, before each start of CloudNet: puts the
 * helper's cluster into CloudNet's config, as the user `cloudnet`. CloudNet
 * does not start when this fails, rather than with another listener than
 * the one it should have. Nor does it while this machine does not have the
 * address (WireGuard is not up): CloudNet takes an address it cannot use
 * without a word and lets its services listen on 127.0.0.1 instead, where
 * the other nodes do not reach them. systemd tries again every 10 s.
 */
export async function applyClusterFile(
  dir: string,
  o: { configPath?: string; hasAddress?: (address: string) => boolean } = {},
): Promise<string> {
  const cluster = await readClusterFile(dir);
  if (!cluster) return "This node is in no cluster: CloudNet's config stays as it is.";
  if (cluster.mode === "cluster" && !(o.hasAddress ?? hasAddress)(cluster.address)) {
    throw new Error(`WireGuard is not up: this machine has no address ${cluster.address}, so CloudNet does not start yet`);
  }
  const { cloudnetDir, nodePort } = await loadCloudnetConfig(o.configPath);
  const file = path.join(cloudnetDir, CLOUDNET_CONFIG_FILE);
  const { text, mode } = await readSmall(file, CLOUDNET_CONFIG_MAX_BYTES);
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not JSON`);
  }
  const next = `${JSON.stringify(mergeCluster(config, cluster, nodePort), null, 2)}\n`;
  // Not for others to read: it holds the cluster's id.
  if (next !== text) await writeWhole(cloudnetDir, CLOUDNET_CONFIG_FILE, next, { file: (mode & 0o660) | 0o600 });
  return cluster.mode === "cluster"
    ? `CloudNet runs as ${cluster.self} at ${cluster.address} with ${cluster.nodes.length} other node(s).`
    : "CloudNet runs alone, on 127.0.0.1.";
}
