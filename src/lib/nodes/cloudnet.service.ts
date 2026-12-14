import "server-only";

import mongoose from "mongoose";
import { HostError, type HostErrorCode } from "@/host/errors";
import { ProtocolError } from "@/host/protocol/check";
import {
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
import { badRequest, HttpError, notFound } from "@/lib/api/errors";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { OrderError, sendOrder } from "./outbox";
import { isOnline } from "./presence";
import { notServedMessage } from "./runner-support";
import { isPanelReservedPort } from "./setup";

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
 * Opening and closing a port, and restarting CloudNet, are audited once they
 * are done. One the node refused is not. One whose outcome is not known (the
 * helper or the node did not answer in time, or failed half way) is audited
 * as such, before the panel asks the node again for its ports: the log never
 * misses a port that may be open.
 */

const NOT_A_CLOUDNET_NODE = "This is not a CloudNet node";
const AWAY_TEXT = "The node cannot be reached right now";

/**
 * A port the owner opened in ufw by hand: the node's helper refuses to open
 * (or later close) it, and books nothing (REFUSED with these words). The
 * page names it with its own text.
 */
export const OPEN_OUTSIDE_PANEL = "OPEN_OUTSIDE_PANEL";
const OUTSIDE_PANEL_WORDS = /\bis already open outside the panel\b/;

/** The codes of the node's (and the host's) refusals: they come back as HostError. */
const HOST_CODES = new Set<HostErrorCode>([
  "WRONG_ROLE",
  "PATH_REFUSED",
  "RESERVED_PORT",
  "FIXED_PORT",
  "NOT_OPENED",
  "TOO_MANY_PORTS",
  "HELPER_UNREACHABLE",
  "CLOUDNET_UNREACHABLE",
  "REST_AUTH_FAILED",
  "TOO_LARGE",
  "REFUSED",
  "NOT_FOUND",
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
  "REFUSED",
  "WRONG_ROLE",
  "UNKNOWN_ORDER",
  "INVALID_NODE",
  "NOT_ACTIVE",
  "BUSY",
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

async function audit(
  action: ProjectLogAction,
  actor: mongoose.Types.ObjectId | string,
  details: Record<string, unknown>,
): Promise<void> {
  await ProjectLogModel.create({ projectKey: NODES_LOG_KEY, action, actor, details });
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

/** What a failed order is to the caller: the node's refusal, the node away, or its own message. */
function fromOrder(node: CloudnetNode, err: unknown): Error {
  if (!(err instanceof OrderError)) return err instanceof Error ? err : new Error(String(err));
  if (err.code === "BUSY") return new HostError("HOST_UNREACHABLE", "The node has too many orders waiting");
  if (AWAY.has(err.code)) return new HostError("HOST_UNREACHABLE", notServedMessage(node.id) || AWAY_TEXT);
  const message = err.detail ?? err.message;
  if (err.code === "REFUSED" && OUTSIDE_PANEL_WORDS.test(message)) return new HttpError(409, message, OPEN_OUTSIDE_PANEL);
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
    throw fromOrder(node, err);
  }
}

declare global {
  var aetheraCloudnetHelperLocks: Map<string, Promise<unknown>> | undefined;
}

/**
 * The orders that go on to a node's root helper (its ports, the restart),
 * one at a time per node: the next is given only once the last has its
 * answer, so each is carried out within its own wait (orderTimeoutMs covers
 * the runner's budget for one helper call, not for a queue of them).
 */
function oneAtATime<T>(nodeId: string, work: () => Promise<T>): Promise<T> {
  const locks = (globalThis.aetheraCloudnetHelperLocks ??= new Map());
  const before = locks.get(nodeId) ?? Promise.resolve();
  const run = before.then(work, work);
  const tail = run.catch(() => {});
  locks.set(nodeId, tail);
  void tail.then(() => {
    if (locks.get(nodeId) === tail) locks.delete(nodeId);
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

export async function cloudnetHostMetrics(nodeId: string): Promise<HostMetrics> {
  const node = await reachableNode(nodeId);
  return order<HostMetrics>(node, "cloudnet.hostMetrics", {});
}

// ---------------------------------------------------------------------------
// The restart and the ports
// ---------------------------------------------------------------------------

/**
 * Gives an order that changes the node and audits it: once it is done, or,
 * when its outcome is not known, as such before `afterUnknown` runs (a
 * refusal before the node acted is not audited).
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
  let answer: T;
  try {
    answer = (await sendOrder(node.id, type, args as Record<string, unknown>, orderTimeoutMs(type, args))) as T;
  } catch (err) {
    const code = err instanceof OrderError ? err.code : "FAILED";
    if (err instanceof OrderError && REFUSED_BEFORE_ACTING.has(code)) throw fromOrder(node, err);
    await audit(action, actorId, { ...details, result: "unknown", error: code });
    return unknown(code, fromOrder(node, err).message);
  }
  await audit(action, actorId, details);
  return answer;
}

/** Restarts CloudNet on the node (its helper does; the restart is not waited for). Audited once the node took it. */
export async function restartCloudnet(nodeId: string, actorId: string): Promise<{ state: "restarting" }> {
  const node = await reachableNode(nodeId);
  return oneAtATime(node.id, () =>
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
  );
}

/** The ports open on the node: those the panel opened, and those that stay open. */
export async function listNodePorts(nodeId: string): Promise<PortList> {
  const node = await reachableNode(nodeId);
  return oneAtATime(node.id, () => order<PortList>(node, "cloudnet.ports", {}));
}

async function changePort(
  nodeId: string,
  value: unknown,
  actorId: string,
  how: { type: "cloudnet.openPort" | "cloudnet.closePort"; action: ProjectLogAction; verb: "opened" | "closed" },
): Promise<PortList> {
  const spec = portSpec(value);
  const node = await reachableNode(nodeId);
  const details = { nodeId: node.id, nodeName: node.name, port: spec.port, proto: spec.proto };
  return oneAtATime(node.id, () =>
    audited<PortList>(node, how.type, spec, actorId, how.action, details, async (code, reason) => {
      // The port may be open (or closed) now: it is in the log, and the node is asked again.
      const now = await order<PortList>(node, "cloudnet.ports", {}).catch(() => null);
      throw new OutcomeUnknown(
        `It is not known whether port ${spec.port}/${spec.proto} was ${how.verb} on node ${node.name}: ${reason}`,
        code,
        now,
      );
    }),
  );
}

/** Opens a port on the node's firewall. Audited once it is open; a refusal is not audited. */
export function openNodePort(nodeId: string, spec: unknown, actorId: string): Promise<PortList> {
  return changePort(nodeId, spec, actorId, { type: "cloudnet.openPort", action: "NODE_PORT_OPENED", verb: "opened" });
}

/** Closes a port the panel opened on the node. Audited once it is closed; a refusal is not audited. */
export function closeNodePort(nodeId: string, spec: unknown, actorId: string): Promise<PortList> {
  return changePort(nodeId, spec, actorId, { type: "cloudnet.closePort", action: "NODE_PORT_CLOSED", verb: "closed" });
}

/** For tests: forgets the order of the helper's orders. */
export function forgetHelperLocks(): void {
  globalThis.aetheraCloudnetHelperLocks?.clear();
}
