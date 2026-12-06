import "server-only";

import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { InstallTokenModel } from "@/lib/db/models/install-token";
import {
  NODE_NAME_PATTERN,
  NodeModel,
  RESERVED_NODE_NAMES,
  type INode,
  type NodeCapacity,
  type NodeState,
} from "@/lib/db/models/node";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { badRequest, conflict, notFound } from "@/lib/api/errors";
import { b64url, sha256Hex } from "@/host/protocol/codec";
import { fingerprint, signBytes, verifyBytes } from "@/host/protocol/keys";
import { parseEnrollRequest, statement } from "@/host/protocol/messages";
import { forgetActiveNodeIds } from "./gateway";
import { getPanelIdentity } from "./identity";
import { GatewayError } from "./limits";
import { endSessions } from "./sessions";
import { dropNode } from "./outbox";
import { closeTransfersOf } from "./bulk";
import { forget, isOnline } from "./presence";
import { getLocalHost, LOCAL_HOST_ID } from "@/lib/hosts";
import { APP_VERSION } from "@/lib/version";

/** An install token is good for this long, once. */
export const INSTALL_TOKEN_TTL_MS = 15 * 60_000;

async function audit(
  action: ProjectLogAction,
  actor: mongoose.Types.ObjectId | string,
  details: Record<string, unknown>,
): Promise<void> {
  await ProjectLogModel.create({ projectKey: NODES_LOG_KEY, action, actor, details });
}

// ---------------------------------------------------------------------------
// Adding a node
// ---------------------------------------------------------------------------

export interface AddedNode {
  nodeId: string;
  nodeName: string;
  /** Shown once, in the install command. Only its hash is stored. */
  token: string;
  expiresAt: Date;
}

export function isNodeName(name: unknown): name is string {
  return typeof name === "string" && NODE_NAME_PATTERN.test(name) && !RESERVED_NODE_NAMES.includes(name);
}

/**
 * Adds a node by name (or takes the pending one of that name) and makes an
 * install token for it, good for 15 minutes and once. Earlier tokens of the
 * node that were not used end now.
 */
export async function addNode(name: string, actorId: string): Promise<AddedNode> {
  if (!isNodeName(name)) {
    throw badRequest(
      "A node name has 1 to 40 lower-case letters, digits and dashes, and does not start or end with a dash",
    );
  }
  await connectDB();
  // The panel's key is made now, not by the first runner that asks.
  await getPanelIdentity();

  let node = await NodeModel.findOne({ name, state: { $in: ["pending", "active"] } });
  if (node?.state === "active") throw conflict("A node of this name is enrolled already");
  if (!node) {
    try {
      node = await NodeModel.create({ name, createdBy: actorId });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw conflict("A node of this name is being added already");
      throw err;
    }
  }

  const now = new Date();
  await InstallTokenModel.updateMany(
    { node: node._id, usedAt: { $exists: false }, expiresAt: { $gt: now } },
    { $set: { expiresAt: now } },
  );
  const token = b64url(randomBytes(32));
  const expiresAt = new Date(now.getTime() + INSTALL_TOKEN_TTL_MS);
  await InstallTokenModel.create({
    tokenHash: sha256Hex(token),
    node: node._id,
    nodeName: node.name,
    createdBy: actorId,
    expiresAt,
  });
  return { nodeId: node._id.toString(), nodeName: node.name, token, expiresAt };
}

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------

export interface Enrollment {
  nodeId: string;
  nodeName: string;
  panelPublicKey: string;
  panelId: string;
  generation: number;
  /**
   * The panel's time of the enrollment: the address the runner enrolled with
   * counts as announced then, so an older announcement is not followed.
   */
  issuedAt: number;
  /** The panel's signature over statement("enrolled", node id, runner key, generation, issuedAt). */
  signature: string;
}

/**
 * Why an enrollment was refused: the token was used or ran out, the runner
 * could not prove it holds its key, the key is another node's, or the node
 * is no longer waiting (revoked, or enrolled already).
 */
type Refusal = "used" | "expired" | "proof" | "key" | "node";

/**
 * Notes a refused enrollment: in the audit log when the token is one the
 * panel made (its maker is the actor), in the server log always.
 */
async function refuseEnrollment(tokenHash: string, fallback: Refusal): Promise<never> {
  const token = await InstallTokenModel.findOne({ tokenHash }).lean();
  if (!token) {
    console.warn("[nodes] Enrollment refused: a token the panel does not know");
    throw new GatewayError(403, "Enrollment refused");
  }
  // A token that could not be taken was either used or ran out.
  const reason: Refusal = fallback === "used" && !token.usedAt ? "expired" : fallback;
  console.warn(`[nodes] Enrollment as node "${token.nodeName}" refused: ${reason}`);
  await audit("NODE_ENROLL_REFUSED", token.createdBy, {
    nodeId: token.node.toString(),
    nodeName: token.nodeName,
    reason,
    by: "runner",
  });
  throw new GatewayError(403, "Enrollment refused");
}

/**
 * A runner enrolls: its install token, its public key and its signature
 * proving it holds the key. The token is used at most once (also when two
 * runners race with it); the key is bound to the node the token was made
 * for; the answer carries the panel's key, signed, for the runner to pin.
 */
export async function enrollRunner(body: unknown): Promise<Enrollment> {
  const request = parseEnrollRequest(body);
  const tokenHash = sha256Hex(request.token);
  await connectDB();

  if (!verifyBytes(request.publicKey, statement("enroll", tokenHash, request.publicKey), request.proof)) {
    return refuseEnrollment(tokenHash, "proof");
  }

  const now = new Date();
  const taken = await InstallTokenModel.findOneAndUpdate(
    { tokenHash, usedAt: { $exists: false }, expiresAt: { $gt: now } },
    { $set: { usedAt: now } },
    { new: true },
  ).lean();
  if (!taken) return refuseEnrollment(tokenHash, "used");

  const panel = await getPanelIdentity();
  const keyFingerprint = fingerprint(request.publicKey);
  let node: INode | null;
  try {
    node = await NodeModel.findOneAndUpdate(
      { _id: taken.node, state: "pending" },
      {
        $set: {
          state: "active",
          publicKey: request.publicKey,
          keyFingerprint,
          runnerVersion: request.runnerVersion,
          ...(request.hostname ? { hostname: request.hostname } : {}),
          // Not seen yet: online comes with the runner's first call with a session.
          enrolledAt: now,
        },
      },
      { new: true },
    ).lean<INode>();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return refuseEnrollment(tokenHash, "key");
    throw err;
  }
  if (!node) return refuseEnrollment(tokenHash, "node");
  forgetActiveNodeIds();

  const nodeId = node._id.toString();
  await audit("NODE_ADDED", taken.createdBy, {
    nodeId,
    nodeName: node.name,
    keyFingerprint,
    runnerVersion: request.runnerVersion,
    ...(request.hostname ? { hostname: request.hostname } : {}),
  });
  const issuedAt = Date.now();
  return {
    nodeId,
    nodeName: node.name,
    panelPublicKey: panel.publicKey,
    panelId: panel.panelId,
    generation: panel.generation,
    issuedAt,
    signature: signBytes(
      panel.privateKey,
      statement("enrolled", nodeId, request.publicKey, panel.generation, issuedAt),
    ),
  };
}

// ---------------------------------------------------------------------------
// Revoking
// ---------------------------------------------------------------------------

/**
 * Takes a node's key away: its sessions end at once, its connections close,
 * its waiting orders fail, and it cannot open a session again. Its record
 * stays, with the key, so the key can never be enrolled again.
 */
export async function revokeNode(nodeId: string, actorId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  await connectDB();
  const now = new Date();
  const node = await NodeModel.findOneAndUpdate(
    { _id: nodeId, state: { $in: ["pending", "active"] } },
    { $set: { state: "revoked", revokedAt: now, revokedBy: actorId } },
    { new: true },
  ).lean<INode>();
  if (!node) throw notFound("Node not found");

  await InstallTokenModel.updateMany(
    { node: node._id, usedAt: { $exists: false }, expiresAt: { $gt: now } },
    { $set: { expiresAt: now } },
  );
  endSessions(nodeId);
  dropNode(nodeId, "The node was revoked", true);
  forgetActiveNodeIds();
  closeTransfersOf(nodeId);
  forget(nodeId);
  await audit("NODE_REVOKED", actorId, {
    nodeId,
    nodeName: node.name,
    ...(node.keyFingerprint ? { keyFingerprint: node.keyFingerprint } : {}),
  });
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

export interface NodeRow {
  id: string;
  name: string;
  state: NodeState;
  online: boolean;
  runnerVersion: string | null;
  hostname: string | null;
  keyFingerprint: string | null;
  capacity: NodeCapacity | null;
  capacityAt: string | null;
  lastSeenAt: string | null;
  enrolledAt: string | null;
  createdAt: string;
}

export async function listNodes(): Promise<NodeRow[]> {
  await connectDB();
  const docs = await NodeModel.find().sort({ state: 1, name: 1 }).lean<INode[]>();
  const order: Record<NodeState, number> = { active: 0, pending: 1, revoked: 2 };
  return docs
    .map((n) => {
      const id = n._id.toString();
      return {
        id,
        name: n.name,
        state: n.state,
        online: n.state === "active" && isOnline(id, n.lastSeenAt),
        runnerVersion: n.runnerVersion ?? null,
        hostname: n.hostname ?? null,
        keyFingerprint: n.keyFingerprint ?? null,
        capacity: n.capacity ?? null,
        capacityAt: n.capacityAt?.toISOString() ?? null,
        lastSeenAt: n.lastSeenAt?.toISOString() ?? null,
        enrolledAt: n.enrolledAt?.toISOString() ?? null,
        createdAt: n.createdAt.toISOString(),
      };
    })
    .sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
}

/** The panel's own machine, first row of the list. */
export async function localHostRow(): Promise<{
  id: string;
  online: true;
  version: string;
  capacity: NodeCapacity | null;
}> {
  const capacity = await getLocalHost()
    .system.capacity()
    .catch(() => null);
  return { id: LOCAL_HOST_ID, online: true, version: APP_VERSION, capacity };
}

/** The state of one node, for the dialog that waits for it to come online. */
export async function nodeState(nodeId: string): Promise<{ state: NodeState; online: boolean } | null> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) return null;
  await connectDB();
  const n = await NodeModel.findById(nodeId).select("state lastSeenAt").lean<INode>();
  if (!n) return null;
  return { state: n.state, online: n.state === "active" && isOnline(nodeId, n.lastSeenAt) };
}

/** The active nodes the panel hears from now. */
export async function listNodeIdsOnline(): Promise<string[]> {
  await connectDB();
  const nodes = await NodeModel.find({ state: "active" }).select("_id").lean();
  return nodes.map((n) => n._id.toString()).filter((id) => isOnline(id));
}
