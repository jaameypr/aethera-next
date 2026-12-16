import "server-only";

import mongoose from "mongoose";
import { HELPER_NOT_SENT_TEXT, HostError, type HostErrorCode } from "@/host/errors";
import { ProtocolError } from "@/host/protocol/check";
import type { CloudnetFilesOrderType } from "@/host/protocol/cloudnet-files";
import {
  parseBulkDownload,
  parseBulkUpload,
  parsePortSpec,
  parseRestCall,
  relayPathProblem,
  type HostMetrics,
  type PortList,
  type PortSpec,
  type RestAnswer,
  type RestCall,
} from "@/host/protocol/cloudnet";
import { orderTimeoutMs, type OrderType } from "@/host/protocol/messages";
import {
  CLUSTER_PEERS_MAX,
  parseClusterConfigSpec,
  parseWireguardSpec,
  type ClusterConfigSpec,
  type ClusterStatus,
  type PeerName,
  type WireguardSpec,
} from "@/host/protocol/cluster";
import { badRequest, HttpError, notFound, publicErrorMessage } from "@/lib/api/errors";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { connectDB } from "@/lib/db/connection";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { OrderError, sendOrder } from "./outbox";
import { isOnline } from "./presence";
import { notServedMessage } from "./runner-support";
import { isPanelReservedPort } from "./setup";
import { assertTransferRoom, receiveForOrder, sendForOrder, type TransferPurpose } from "./transfer";

/**
 * What the panel asks of a CloudNet node: its REST API through the relay,
 * its host's metrics, a restart of CloudNet, and the ports its firewall
 * opens. Each is an order to the node's runner; the ports and the restart go
 * on to its root helper there.
 *
 * Only an active CloudNet node is asked (WRONG_ROLE for a servers node), and
 * only while it is online. The panel refuses the ports it reserves itself
 * before it asks; the node refuses the rest (its SSH ports, the proxy's).
 *
 * Opening and closing a port, and restarting CloudNet, leave two entries in
 * the audit log, which is only added to: one that it was asked for, written
 * before the order is given (if that write fails, nothing is sent), and one
 * with its outcome: done, refused before the node acted, or unknown (the
 * helper or the node did not answer in time, or failed half way; the panel
 * then asks the node again for its ports). Should the panel stop while the
 * order is out, or the second write fail, the first entry stays and says
 * that the change may have been made.
 *
 * The orders to a node's helper wait in a line of their own, one at a time
 * and at most HELPER_LINE_MAX long; one whose request was given up before
 * its turn is dropped without being sent or logged.
 */

const NOT_A_CLOUDNET_NODE = "This is not a CloudNet node";
const AWAY_TEXT = "The node cannot be reached right now";

/**
 * The codes of the node's (and the host's) refusals: they come back as
 * HostError. OPEN_OUTSIDE_PANEL is a port the owner opened in ufw by hand:
 * the node's helper neither opens nor closes it, and books nothing.
 */
const HOST_CODES = new Set<HostErrorCode>([
  "WRONG_ROLE",
  "PATH_REFUSED",
  "RESERVED_PORT",
  "FIXED_PORT",
  "NOT_OPENED",
  "TOO_MANY_PORTS",
  "OPEN_OUTSIDE_PANEL",
  "FIREWALL_NOT_OURS",
  "HELPER_UNREACHABLE",
  "HELPER_BUSY",
  "CLOUDNET_UNREACHABLE",
  "REST_AUTH_FAILED",
  "TOO_LARGE",
  "REFUSED",
  "RANGE_TAKEN",
  "NOT_FOUND",
  "NO_DISK_ROOM",
  "FILE_CUT_OFF",
  // The files and backups of static services.
  "LINK_REFUSED",
  "FILE_EXISTS",
  "FILE_CHANGED",
  "NOT_TEXT",
  "BACKUP_BUSY",
  "BACKUP_CHANGED",
  "FILES_CHANGING",
  "NOT_ALL_REMOVED",
  "NODE_UPDATING",
  "FILES_HELPER_MISSING",
  "UPDATE_REFUSED",
]);

/** Orders that did not reach a runner that answers, or that it could not take now. */
const AWAY = new Set(["TIMEOUT", "DROPPED", "UNREACHABLE", "NOT_ACTIVE", "INVALID_NODE", "BUSY"]);

/**
 * The failures of an open, a close or a restart that changed nothing: the
 * panel refused the order before it was given, or the node (or its helper)
 * refused it before it acted. Any other failure leaves the outcome unknown.
 */
const REFUSED_BEFORE_ACTING = new Set([
  "RESERVED_PORT",
  "FIXED_PORT",
  "NOT_OPENED",
  "TOO_MANY_PORTS",
  "OPEN_OUTSIDE_PANEL",
  "FIREWALL_NOT_OURS",
  "REFUSED",
  "UPDATE_REFUSED",
  "WRONG_ROLE",
  "UNKNOWN_ORDER",
  "INVALID_NODE",
  "NOT_ACTIVE",
  "BUSY",
  // The runner's line to its helper was taken: not sent.
  "HELPER_BUSY",
]);

interface CloudnetNode {
  id: string;
  name: string;
}

/**
 * A port change (or a restart) whose outcome is not known: audited as such.
 * For a port, `ports` is what the node said when it was asked again, or null
 * if it could not be asked.
 */
export class OutcomeUnknown extends HttpError {
  constructor(
    message: string,
    code: string,
    readonly ports: PortList | null = null,
  ) {
    super(502, message, code);
    this.name = "OutcomeUnknown";
  }
}

/** Adds an entry to the nodes' audit log; its id. */
async function audit(
  action: ProjectLogAction,
  actor: mongoose.Types.ObjectId | string,
  details: Record<string, unknown>,
): Promise<string> {
  const entry = await ProjectLogModel.create({ projectKey: NODES_LOG_KEY, action, actor, details });
  return entry._id.toString();
}

/** The active CloudNet node of `nodeId`: 404 for one that is not there or not active, 409 for a servers node. */
async function cloudnetNode(nodeId: string): Promise<CloudnetNode> {
  if (typeof nodeId !== "string" || !mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  await connectDB();
  const node = await NodeModel.findById(nodeId)
    .select("name state role")
    .lean<{ _id: mongoose.Types.ObjectId; name: string; state: string; role?: string }>();
  if (!node || node.state !== "active") throw notFound("Node not found");
  // A node from before roles is a servers node.
  if ((node.role ?? "servers") !== "cloudnet") throw new HttpError(409, NOT_A_CLOUDNET_NODE, "WRONG_ROLE");
  return { id: node._id.toString(), name: node.name };
}

/** An online CloudNet node, or HOST_UNREACHABLE before anything is sent. */
async function reachableNode(nodeId: string): Promise<CloudnetNode> {
  const node = await cloudnetNode(nodeId);
  if (!isOnline(node.id)) throw new HostError("HOST_UNREACHABLE", notServedMessage(node.id) || AWAY_TEXT);
  return node;
}

/**
 * An older runner says "not sent" with HELPER_UNREACHABLE, which also means
 * "no answer, outcome unknown": by its text it is HELPER_BUSY, as a newer
 * runner says it.
 */
function readOrderError(err: unknown): unknown {
  if (err instanceof OrderError && err.code === "HELPER_UNREACHABLE" && (err.detail ?? err.message) === HELPER_NOT_SENT_TEXT) {
    return new OrderError(err.message, "HELPER_BUSY", err.detail);
  }
  return err;
}

/** What a failed order is to the caller: the node's refusal, the node away, or its own message. */
function fromOrder(node: CloudnetNode, err: unknown): Error {
  if (!(err instanceof OrderError)) return err instanceof Error ? err : new Error(String(err));
  if (err.code === "BUSY") return new HostError("HOST_UNREACHABLE", "The node has too many orders waiting");
  if (AWAY.has(err.code)) return new HostError("HOST_UNREACHABLE", notServedMessage(node.id) || AWAY_TEXT);
  const message = err.detail ?? err.message;
  if (HOST_CODES.has(err.code as HostErrorCode)) return new HostError(err.code as HostErrorCode, message);
  // A text the node wrote for the user: told where it came from.
  if (err.code === "HOST_MESSAGE") return new Error(`Node ${node.name}: ${message}`);
  // Anything else (its answer did not fit, it failed in a way it does not name).
  return new HttpError(502, `Node ${node.name} could not do it (${err.code})`, err.code);
}

async function order<T>(node: CloudnetNode, type: OrderType, args: unknown): Promise<T> {
  try {
    return (await sendOrder(node.id, type, args as Record<string, unknown>, orderTimeoutMs(type, args))) as T;
  } catch (err) {
    throw fromOrder(node, readOrderError(err));
  }
}

/** How many orders to a node's helper may be in line at once, the one carried out included. */
export const HELPER_LINE_MAX = 4;

/** A node's line: the end of its last order, and how many are in it. */
interface HelperLine {
  tail: Promise<void>;
  size: number;
}

declare global {
  var aetheraCloudnetHelperLines: Map<string, HelperLine> | undefined;
}

/**
 * The orders that go on to a node's root helper (its ports, the restart),
 * one at a time per node: the next is given only once the last has its
 * answer, so each is carried out within its own wait (orderTimeoutMs covers
 * the runner's budget for one helper call, not for a queue of them).
 *
 * The line holds at most HELPER_LINE_MAX: one more is refused (409 BUSY)
 * and nothing is sent. An order whose request was given up (`signal`, the
 * client went away) before its turn is dropped: not sent, not logged.
 */
function oneAtATime<T>(nodeId: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const lines = (globalThis.aetheraCloudnetHelperLines ??= new Map());
  let line = lines.get(nodeId);
  if (!line) {
    line = { tail: Promise.resolve(), size: 0 };
    lines.set(nodeId, line);
  }
  if (line.size >= HELPER_LINE_MAX) {
    return Promise.reject(new HttpError(409, "Port changes for this node are still under way", "BUSY"));
  }
  const mine = line;
  mine.size += 1;
  const turn = (): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(new HttpError(409, "The request was given up before its turn", "ABORTED"));
    }
    return work();
  };
  const run = mine.tail.then(turn, turn);
  mine.tail = run.then(
    () => undefined,
    () => undefined,
  );
  void mine.tail.then(() => {
    mine.size -= 1;
    if (mine.size === 0 && lines.get(nodeId) === mine) lines.delete(nodeId);
  });
  return run;
}

/** A port as the panel takes it: a whole port and tcp or udp (400), none the panel reserves (400 RESERVED_PORT). */
function portSpec(value: unknown): PortSpec {
  let spec: PortSpec;
  try {
    spec = parsePortSpec(value);
  } catch (err) {
    if (err instanceof ProtocolError) throw badRequest(err.message);
    throw err;
  }
  if (isPanelReservedPort(spec.port)) {
    throw new HostError(
      "RESERVED_PORT",
      `Port ${spec.port} is not opened from the panel: ports below 1024, CloudNet's own (1410, 2812) and WireGuard's (51820) stay as they are`,
    );
  }
  return spec;
}

// ---------------------------------------------------------------------------
// The relay and the metrics
// ---------------------------------------------------------------------------

/**
 * A call to the node's CloudNet REST API, through its runner. The path is
 * checked first (PATH_REFUSED, 400): a path the relay does not take is never
 * sent. Its answer is CloudNet's, as it gave it: the caller shows it as text.
 */
export async function cloudnetRest(nodeId: string, call: RestCall): Promise<RestAnswer> {
  const path = (call as { path?: unknown } | null)?.path;
  const problem = typeof path === "string" ? relayPathProblem(path) : "The path is not a text";
  if (problem) throw new HostError("PATH_REFUSED", problem);
  let checked: RestCall;
  try {
    checked = parseRestCall(call);
  } catch (err) {
    if (err instanceof ProtocolError) throw badRequest(err.message);
    throw err;
  }
  const node = await reachableNode(nodeId);
  return order<RestAnswer>(node, "cloudnet.rest", checked);
}

/** Where bytes go to or come from at CloudNet's REST API: a template's endpoint (BULK_PATHS, protocol/cloudnet.ts). */
export interface CloudnetBytes {
  path: string;
  query: Record<string, string>;
}

/** Whether the node is there and has a free slot for `purpose`: throws what a transfer would be refused with. */
export async function assertCloudnetTransfer(nodeId: string, purpose: TransferPurpose): Promise<void> {
  assertTransferRoom((await reachableNode(nodeId)).id, purpose);
}

/**
 * Writes `data` to a file of a template on the node, through its runner: the
 * runner has all of it, and that is `size` bytes, before CloudNet is given
 * any. Whatever happens, a stream is let go of.
 */
export async function cloudnetUpload(
  nodeId: string,
  to: CloudnetBytes,
  data: Uint8Array | ReadableStream<Uint8Array>,
  size: number,
  purpose: TransferPurpose,
): Promise<void> {
  let node: CloudnetNode;
  try {
    node = await reachableNode(nodeId);
  } catch (err) {
    if (!(data instanceof Uint8Array)) await data.cancel().catch(() => {});
    throw err;
  }
  await sendForOrder(node.id, data, purpose, ({ transfer }) =>
    order<void>(node, "cloudnet.restUpload", parseBulkUpload({ ...to, transfer, size })),
  );
}

/**
 * What the node's CloudNet gives for `from`, as a stream, at most `maxBytes`
 * of it. It is there once the runner has all of it: CloudNet is done with it
 * by then, however long the stream is read.
 */
export async function cloudnetDownload(
  nodeId: string,
  from: CloudnetBytes,
  maxBytes: number,
  purpose: TransferPurpose,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null }> {
  const node = await reachableNode(nodeId);
  return receiveForOrder(node.id, purpose, { maxBytes }, ({ transfer }) =>
    order<void>(node, "cloudnet.restDownload", parseBulkDownload({ ...from, transfer })),
  );
}

/** Throws HOST_UNREACHABLE for a node that is away, and what an order to it would be refused with otherwise. */
export async function assertCloudnetReachable(nodeId: string): Promise<void> {
  await reachableNode(nodeId);
}

/**
 * An order for the files or the backups of a static service (#60, #61). A
 * runner from before them does not know it: told as what to do about it.
 */
export async function cloudnetDiskOrder<T>(
  nodeId: string,
  type: CloudnetFilesOrderType,
  args: Record<string, unknown>,
): Promise<T> {
  const node = await reachableNode(nodeId);
  try {
    return await order<T>(node, type, args);
  } catch (err) {
    if (err instanceof HttpError && err.code === "UNKNOWN_ORDER") {
      throw new HttpError(
        409,
        "This node's runner does not know files and backups of services yet. Update it under Admin → Nodes.",
        "RUNNER_TOO_OLD",
      );
    }
    throw err;
  }
}

export async function cloudnetHostMetrics(nodeId: string): Promise<HostMetrics> {
  const node = await reachableNode(nodeId);
  return order<HostMetrics>(node, "cloudnet.hostMetrics", {});
}

// ---------------------------------------------------------------------------
// The restart and the ports
// ---------------------------------------------------------------------------

/**
 * Gives an order that changes the node, with its two audit entries: that it
 * was asked for, before the order is given (if that write fails, nothing is
 * sent), and its outcome once it is known: done, refused before the node
 * acted (`result: "refused"`), or unknown (`result: "unknown"`, then
 * `unknown` runs). The outcome names the first entry (`request`). Should
 * its write fail, the first entry stays, and the caller still gets what the
 * node said. What the caller is told of an error is what a client may see
 * (publicErrorMessage): no text of the database, no path of the host.
 */
async function audited<T>(
  node: CloudnetNode,
  type: OrderType,
  args: unknown,
  actorId: string,
  action: ProjectLogAction,
  details: Record<string, unknown>,
  unknown: (code: string, reason: string) => Promise<never>,
): Promise<T> {
  const request = await audit(action, actorId, { ...details, result: "requested" });
  const outcome = async (more: Record<string, unknown>): Promise<void> => {
    try {
      await audit(action, actorId, { ...details, ...more, request });
    } catch (err) {
      // The entry that it was asked for stays: the change may have been made.
      console.error(`[cloudnet] The outcome of ${type} on node ${node.name} was not written to the log:`, err);
    }
  };
  let answer: T;
  try {
    answer = (await sendOrder(node.id, type, args as Record<string, unknown>, orderTimeoutMs(type, args))) as T;
  } catch (raw) {
    const err = readOrderError(raw);
    const code = err instanceof OrderError ? err.code : "FAILED";
    if (err instanceof OrderError && REFUSED_BEFORE_ACTING.has(code)) {
      await outcome({ result: "refused", error: code });
      throw fromOrder(node, err);
    }
    await outcome({ result: "unknown", error: code });
    return unknown(code, publicErrorMessage(fromOrder(node, err)));
  }
  await outcome({});
  return answer;
}

/** Restarts CloudNet on the node (its helper does; the restart is not waited for). Audited when asked for and once the node took it. */
export async function restartCloudnet(
  nodeId: string,
  actorId: string,
  signal?: AbortSignal,
): Promise<{ state: "restarting" }> {
  const node = await reachableNode(nodeId);
  return oneAtATime(
    node.id,
    () =>
    audited<{ state: "restarting" }>(
      node,
      "cloudnet.restart",
      {},
      actorId,
      "CLOUDNET_RESTARTED",
      { nodeId: node.id, nodeName: node.name },
      async (code, reason) => {
        throw new OutcomeUnknown(`It is not known whether CloudNet restarts on node ${node.name}: ${reason}`, code);
      },
    ),
    signal,
  );
}

/** The ports open on the node: those the panel opened, and those that stay open. */
export async function listNodePorts(nodeId: string, signal?: AbortSignal): Promise<PortList> {
  const node = await reachableNode(nodeId);
  return oneAtATime(node.id, () => order<PortList>(node, "cloudnet.ports", {}), signal);
}

async function changePort(
  nodeId: string,
  value: unknown,
  actorId: string,
  how: { type: "cloudnet.openPort" | "cloudnet.closePort"; action: ProjectLogAction; verb: "opened" | "closed" },
  signal?: AbortSignal,
): Promise<PortList> {
  const spec = portSpec(value);
  const node = await reachableNode(nodeId);
  const details = { nodeId: node.id, nodeName: node.name, port: spec.port, proto: spec.proto };
  return oneAtATime(
    node.id,
    () =>
      audited<PortList>(node, how.type, spec, actorId, how.action, details, async (code, reason) => {
        // The port may be open (or closed) now: it is in the log, and the node is asked again.
        const now = await order<PortList>(node, "cloudnet.ports", {}).catch(() => null);
        throw new OutcomeUnknown(
          `It is not known whether port ${spec.port}/${spec.proto} was ${how.verb} on node ${node.name}: ${reason}`,
          code,
          now,
        );
      }),
    signal,
  );
}

/** Opens a port on the node's firewall. Audited when asked for and with its outcome. */
export function openNodePort(nodeId: string, spec: unknown, actorId: string, signal?: AbortSignal): Promise<PortList> {
  return changePort(
    nodeId,
    spec,
    actorId,
    { type: "cloudnet.openPort", action: "NODE_PORT_OPENED", verb: "opened" },
    signal,
  );
}

/** Closes a port the panel opened on the node. Audited when asked for and with its outcome. */
export function closeNodePort(nodeId: string, spec: unknown, actorId: string, signal?: AbortSignal): Promise<PortList> {
  return changePort(
    nodeId,
    spec,
    actorId,
    { type: "cloudnet.closePort", action: "NODE_PORT_CLOSED", verb: "closed" },
    signal,
  );
}

// ---------------------------------------------------------------------------
// The cluster (#63)
// ---------------------------------------------------------------------------

/**
 * A node's part in its network's cluster: what it has (its WireGuard key and
 * peers, CloudNet's cluster entries, whether CloudNet runs), and the orders
 * that set it. Who gives them (lib/networks/cluster-*.ts) writes the
 * network's log, and takes every node, peer and address from one network.
 * The specs are checked here as the node will check them, so a mistake of
 * the panel ends here and not half way through a cluster.
 */
export async function nodeClusterStatus(nodeId: string): Promise<ClusterStatus> {
  const node = await reachableNode(nodeId);
  return oneAtATime(node.id, () => order<ClusterStatus>(node, "cloudnet.cluster", {}));
}

/** Who may be a peer of the node as the records are now: the other active nodes of its network with a place in the cluster. */
async function peersAllowed(nodeId: string): Promise<PeerName[]> {
  const node = await NodeModel.findById(nodeId).select("network").lean<Pick<INode, "network">>();
  if (!node?.network) return [];
  const others = await NodeModel.find({ _id: { $ne: nodeId }, network: node.network, state: "active", cluster: { $exists: true } })
    .select("cluster")
    .lean<Pick<INode, "cluster">[]>();
  return others
    .flatMap(({ cluster }) => (cluster?.publicKey ? [{ publicKey: cluster.publicKey, address: cluster.address, joins: cluster.state === "joining" }] : []))
    .sort((a, b) => Number(a.joins) - Number(b.joins))
    .map(({ publicKey, address }) => ({ publicKey, address }));
}

/**
 * Sets the node's WireGuard to exactly these peers; null turns it off. One
 * that was revoked since they were put together is left out: that is seen to
 * last, when it is this order's turn. A revoke after that gives an order of
 * its own (keepNodePeers), which comes after this one in the node's line.
 */
export async function setNodeWireguard(nodeId: string, spec: WireguardSpec | null): Promise<ClusterStatus> {
  const args = spec === null ? { off: true } : parseWireguardSpec(spec);
  const node = await reachableNode(nodeId);
  return oneAtATime(node.id, async () => {
    if ("off" in args) return order<ClusterStatus>(node, "cloudnet.wireguard", args);
    const allowed = await peersAllowed(node.id);
    const peers = args.peers.filter((p) => allowed.some((one) => one.publicKey === p.publicKey && one.address === p.address));
    return order<ClusterStatus>(node, "cloudnet.wireguard", { ...args, peers });
  });
}

/** Ends every WireGuard peer of the node that is no active node of its network's cluster. Lets nobody in, and CloudNet runs on. */
export async function keepNodePeers(nodeId: string): Promise<ClusterStatus> {
  const node = await reachableNode(nodeId);
  return oneAtATime(node.id, async () => {
    // Those still joining come last: a full cluster has no room for them.
    const keep = (await peersAllowed(node.id)).slice(0, CLUSTER_PEERS_MAX);
    return order<ClusterStatus>(node, "cloudnet.wireguard", { keep });
  });
}

/** Sets CloudNet's cluster entries on the node, from its next start on or (`restart`) at once; null: alone again, at once. */
export async function setNodeClusterConfig(nodeId: string, spec: ClusterConfigSpec | null): Promise<void> {
  const args = spec === null ? { local: true } : parseClusterConfigSpec(spec);
  const node = await reachableNode(nodeId);
  await oneAtATime(node.id, () => order(node, "cloudnet.clusterConfig", args));
}

/** Stops CloudNet on the node, and with it all its services. It stays stopped until its unit is started again. */
export async function stopNodeCloudnet(nodeId: string): Promise<void> {
  const node = await reachableNode(nodeId);
  await oneAtATime(node.id, () => order(node, "cloudnet.stop", {}));
}

/** For tests: forgets the lines of the helper's orders. */
export function forgetHelperLocks(): void {
  globalThis.aetheraCloudnetHelperLines?.clear();
}
