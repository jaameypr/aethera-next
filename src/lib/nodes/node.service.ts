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
  type NodeLocal,
  type NodeState,
} from "@/lib/db/models/node";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { badRequest, conflict, HttpError, notFound } from "@/lib/api/errors";
import { HostError } from "@/host/errors";
import { ProjectModel } from "@/lib/db/models/project";
import { canonicalObjectId } from "@/lib/db/object-id";
import { ServerModel } from "@/lib/db/models/server";
import { BackupModel } from "@/lib/db/models/backup";
import { RESTORE_COPY_SWEPT_MS, RestoreCopyModel, type IRestoreCopy } from "@/lib/db/models/restore-copy";
import { b64url, sha256Hex } from "@/host/protocol/codec";
import { fingerprint, signBytes, verifyBytes } from "@/host/protocol/keys";
import { parseEnrollRequest, statement, type EnrollRequest, type LocalClaim, type NodeRole } from "@/host/protocol/messages";
import { CLUSTER_NODES_MAX } from "@/host/protocol/cluster";
import { NetworkModel } from "@/lib/db/models/network";
import { accountIsOpen } from "@/lib/networks/account";
import { assertInstallerFits, pinAtEnrollment } from "@/lib/networks/cloudnet-version";
import { canonicalId } from "@/lib/networks/ids";
import { dropLocalRoute } from "@/lib/networks/local-route.service";
import { resolveNetworkAccessById } from "@/lib/networks/network-access";
import { countBackupsOfNode, settleBackupsOfNode } from "@/lib/networks/backups-of-node";
import { forgetServicesOfNode } from "@/lib/networks/service-records";
import { checkPermission } from "@/lib/services/permission-check";
import { forgetActiveNodeIds } from "./gateway";
import { roleFilter, roleOf } from "./roles";
import { getPanelIdentity } from "./identity";
import { GatewayError } from "./limits";
import { endSessions } from "./sessions";
import { dropNode } from "./outbox";
import { closeTransfersOf } from "./bulk";
import { forgetNode, isConnected, isOnline, lastSeen } from "./presence";
import { getLocalHost, isPanelMachine, LOCAL_HOST_ID, localHostOff, panelEngineId } from "@/lib/hosts";
import { localNode } from "./local-node";
import { cloudnetUninstallCommand, panelUrl, scriptCommand } from "./setup";
import { recordedSupport, settleRunnerUpdates, updatesItself } from "./node-update.service";
import { supportOf, type RunnerSupport } from "./runner-support";
import { APP_VERSION } from "@/lib/version";
import { getSystemSettings } from "@/lib/db/models/system-settings";
import { ROUTING_PROTOCOL } from "@/host/protocol/messages";
import { serverHardening } from "@/host/rules/hardening";
import { ROUTER_PORT } from "@/host/rules/routing";
import { playersDomainOf, protocolOf, routingOf } from "@/lib/routing/routes-sync";
import { setPlayersDomain } from "@/lib/routing/routing.service";
import { serverPortIn } from "@/lib/services/port-check.service";
import { withServerNamesLock } from "@/lib/services/server-folders.service";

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

/**
 * What a CloudNet node is added as: in a network the panel has, by its id.
 * Networks are made on their own (#57), and a CloudNet node is added from its
 * network's Nodes tab.
 */
export interface CloudnetKind {
  role: "cloudnet";
  network: { id: string };
}

export function isNodeName(name: unknown): name is string {
  return typeof name === "string" && NODE_NAME_PATTERN.test(name) && !RESERVED_NODE_NAMES.includes(name);
}

export { roleFilter, roleOf };

/**
 * Why a node cannot be added, as a code the "Add node" dialog says in the
 * user's language (the English text is for the API).
 */
const ADD_REFUSED = {
  NODE_ENROLLED: "A node of this name is enrolled already",
  NODE_BEING_ADDED: "A node of this name is being added already",
  NETWORK_FULL: `A network has at most ${CLUSTER_NODES_MAX} nodes`,
  WAITING_OTHER_NETWORK: "A node of this name waits for its install in another network: remove it first",
} as const;

function addRefused(code: keyof typeof ADD_REFUSED): HttpError {
  return new HttpError(409, ADD_REFUSED[code], code);
}

/**
 * The network a CloudNet node goes into: one the panel has, with room for
 * one more (a node that waits for its install there may be added again). A
 * second node installs as the first did, on its own; a person then connects
 * the two (lib/networks/cluster-connect.ts), as that restarts CloudNet.
 */
async function networkFor(
  networkId: string,
  waiting: { _id: mongoose.Types.ObjectId; network?: mongoose.Types.ObjectId } | null,
): Promise<mongoose.Types.ObjectId> {
  const found = await NetworkModel.findById(networkId).select("_id").lean();
  if (!found) throw notFound("Network not found");
  if (waiting && !(waiting.network && found._id.equals(waiting.network))) throw addRefused("WAITING_OTHER_NETWORK");
  // Revoked ones count: until they are removed they are peers of the others.
  const others = await NodeModel.countDocuments({
    network: found._id,
    state: { $ne: "removed" },
    ...(waiting ? { _id: { $ne: waiting._id } } : {}),
  });
  if (others >= CLUSTER_NODES_MAX) throw addRefused("NETWORK_FULL");
  await assertInstallerFits(found._id.toString(), waiting?._id.toString());
  return found._id;
}

/**
 * Checks what a CloudNet node is added as, before anything is made: a
 * network named by its id, and nothing else. Answers the id, canonical.
 */
function checkKind(kind: CloudnetKind): string {
  if (!kind || kind.role !== "cloudnet") throw badRequest("Not a role");
  const n = kind.network as Record<string, unknown> | null;
  if (!n || typeof n !== "object" || Array.isArray(n)) throw badRequest("A CloudNet node needs a network");
  if (Object.keys(n).join(",") !== "id") throw badRequest("A network is named by its id");
  const id = canonicalId(n.id);
  if (!id) throw badRequest("Not a network");
  return id;
}

/**
 * Adds a node by name (or takes the pending one of that name) and makes an
 * install token for it, good for 15 minutes and once. Earlier tokens of the
 * node that were not used end now.
 *
 * Without `kind` the node is a servers node. With it, a CloudNet node in a
 * network the panel has, which may have others. Node and token are bound to
 * the role (and the network), and a pending node of the name with the other
 * role is refused.
 */
export async function addNode(
  name: string,
  actorId: string,
  kind?: CloudnetKind,
): Promise<AddedNode & { role: NodeRole; networkId: string | null }> {
  if (!isNodeName(name)) {
    throw badRequest(
      "A node name has 1 to 40 lower-case letters, digits and dashes, and does not start or end with a dash",
    );
  }
  const networkId = kind !== undefined ? checkKind(kind) : null;
  const role: NodeRole = kind ? "cloudnet" : "servers";
  await connectDB();
  // The panel's key is made now, not by the first runner that asks.
  await getPanelIdentity();

  let node = await NodeModel.findOne({ name, state: { $in: ["pending", "active"] } });
  if (node?.state === "active") throw addRefused("NODE_ENROLLED");
  if (node && roleOf(node) !== role) {
    throw new HttpError(
      409,
      `A node of this name waits for its install as a ${roleOf(node)} node: remove it first`,
      "WAITING_OTHER_ROLE",
    );
  }
  const network = networkId !== null ? await networkFor(networkId, node) : null;
  if (!node) {
    try {
      node = await NodeModel.create({ name, createdBy: actorId, ...(network ? { role, network } : {}) });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw addRefused("NODE_BEING_ADDED");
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
    ...(network ? { role, network } : {}),
  });
  return {
    nodeId: node._id.toString(),
    nodeName: node.name,
    token,
    expiresAt,
    role,
    networkId: network ? network.toString() : null,
  };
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
  /** What the node is for: the role its token was made for. */
  role: NodeRole;
}

/**
 * Why an enrollment was refused: the token was used or ran out, the runner
 * could not prove it holds its key, the key is another node's, the node is
 * no longer waiting (revoked, or enrolled already), the token is for a node
 * of the other role, or its maker may no longer add the node. A CloudNet
 * runner that says it is on the panel's own machine (#64): it did not prove
 * that, the panel has such a node already, or a server there has one of its
 * ports.
 */
type Refusal =
  | "used"
  | "expired"
  | "proof"
  | "key"
  | "node"
  | "role"
  | "maker"
  | "local-proof"
  | "local-taken"
  | "local-ports";

/**
 * Notes a refused enrollment: in the audit log when the token is one the
 * panel made (its maker is the actor), in the server log always. A runner
 * of the wrong role is told so (the admin ran the other installer), and one
 * on the panel's machine why it cannot be there (`local`: what the admin at
 * the terminal can do about it, said only to a token that is good); every
 * other refusal says nothing more.
 */
async function refuseEnrollment(
  tokenHash: string,
  fallback: Refusal,
  runnerRole?: NodeRole,
  local?: { message: string; port?: number },
): Promise<never> {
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
    ...(reason === "role" && runnerRole ? { runnerRole } : {}),
    ...(local?.port ? { port: local.port } : {}),
  });
  if (reason === "role") throw new GatewayError(403, `This token is for a ${roleOf(token)} node`);
  if (local) throw new GatewayError(403, local.message);
  throw new GatewayError(403, "Enrollment refused");
}

/**
 * Whether the maker of a token may still add the node, as when they made it
 * (#57): their account is there and not disabled, it holds nodes.manage (as
 * stored now, also from a role), and for a CloudNet node it has access to
 * the token's network. Else who lost the right could still bring a machine
 * of their own into the panel, for as long as the token is good. Every token
 * names its maker (the record requires it); one that does not is refused.
 */
async function makerStillMay(token: {
  role?: NodeRole;
  network?: mongoose.Types.ObjectId;
  createdBy?: mongoose.Types.ObjectId;
}): Promise<boolean> {
  const maker = token.createdBy?.toString();
  if (!maker || !(await accountIsOpen(maker)) || !(await checkPermission(maker, "nodes.manage"))) return false;
  if (roleOf(token) !== "cloudnet") return true;
  return !!token.network && !!(await resolveNetworkAccessById(token.network.toString(), maker));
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

  return request.local ? enrollLocal(request, request.local, tokenHash) : enrollWith(request, tokenHash);
}

const LOCAL_TAKEN = "This panel has a CloudNet node on its machine already";

/**
 * Enrolls the CloudNet node of the panel's own machine (#64). Its claim is
 * checked before the token is taken, so after a refusal the admin runs the
 * command again with the same token. The panel's Docker is asked only for a
 * token that is good: no stranger makes it work. Then, alone among the
 * creates and moves of servers on that machine, the place and the ports: no
 * server gets a port of CloudNet's in between.
 */
async function enrollLocal(request: EnrollRequest, claim: LocalClaim, tokenHash: string): Promise<Enrollment> {
  const good = await InstallTokenModel.exists({
    tokenHash,
    usedAt: { $exists: false },
    expiresAt: { $gt: new Date() },
    ...roleFilter(request.role),
  });
  // Refused there with its reason, as without the claim.
  if (!good) return enrollWith(request, tokenHash);

  const proven = await isPanelMachine(claim.nonce, request.token);
  const engine = proven ? await panelEngineId() : null;
  const beside =
    !claim.serversNode || (await NodeModel.exists({ _id: claim.serversNode, state: "active", ...roleFilter("servers") }));
  if (!engine || !beside) {
    return refuseEnrollment(tokenHash, "local-proof", request.role, {
      message: "The panel did not find this install's proof in its own Docker: this is not the machine it runs on",
    });
  }

  const hosts = [LOCAL_HOST_ID, ...(claim.serversNode ? [claim.serversNode] : [])];
  const work = async (): Promise<Enrollment> => {
    const taken = await NodeModel.exists({ "local.engine": engine, state: { $in: ["pending", "active"] } });
    if (taken) return refuseEnrollment(tokenHash, "local-taken", request.role, { message: LOCAL_TAKEN });

    const server = await serverPortIn(hosts, claim);
    if (server) {
      const option = server.port === claim.proxyPort ? "--proxy-port" : "--service-ports";
      return refuseEnrollment(tokenHash, "local-ports", request.role, {
        message: `Port ${server.port} is a server's or a module's on this machine: give CloudNet other ports (${option})`,
        port: server.port,
      });
    }
    if (claim.proxyPort === ROUTER_PORT) {
      for (const host of hosts) {
        if (!(await playersDomainOf(host))) continue;
        return refuseEnrollment(tokenHash, "local-ports", request.role, {
          message: `Port ${ROUTER_PORT} is the panel's router's on this machine: give CloudNet's proxy another one (--proxy-port)`,
          port: ROUTER_PORT,
        });
      }
    }
    return enrollWith(request, tokenHash, {
      engine,
      hosts,
      proxyPort: claim.proxyPort,
      servicePorts: [claim.servicePorts[0], claim.servicePorts[1]],
      memoryMaxMb: claim.memoryMaxMb,
      at: new Date(),
    });
  };
  return withServerNamesLock(LOCAL_HOST_ID, () =>
    claim.serversNode ? withServerNamesLock(claim.serversNode, work) : work(),
  );
}

/** Takes the token, checks its maker and binds the key to its node; `local`: marked as on the panel's machine. */
async function enrollWith(request: EnrollRequest, tokenHash: string, local?: NodeLocal): Promise<Enrollment> {
  const now = new Date();
  const good = { tokenHash, usedAt: { $exists: false }, expiresAt: { $gt: now } };
  // Only a token for the runner's own role is taken; one for the other role stays unused.
  const taken = await InstallTokenModel.findOneAndUpdate(
    { ...good, ...roleFilter(request.role) },
    { $set: { usedAt: now } },
    { new: true },
  ).lean();
  if (!taken) {
    const otherRole = await InstallTokenModel.exists(good);
    return refuseEnrollment(tokenHash, otherRole ? "role" : "used", request.role);
  }

  if (!(await makerStillMay(taken))) return refuseEnrollment(tokenHash, "maker");

  const panel = await getPanelIdentity();
  const keyFingerprint = fingerprint(request.publicKey);
  let node: INode | null;
  try {
    node = await NodeModel.findOneAndUpdate(
      // The node is of the token's role too (both are set when it is added).
      { _id: taken.node, state: "pending", ...roleFilter(request.role) },
      {
        $set: {
          state: "active",
          publicKey: request.publicKey,
          keyFingerprint,
          runnerVersion: request.runnerVersion,
          ...(request.hostname ? { hostname: request.hostname } : {}),
          ...(local ? { local } : {}),
          // Not seen yet: online comes with the runner's first call with a session.
          enrolledAt: now,
        },
      },
      { new: true },
    ).lean<INode>();
  } catch (err) {
    const { code, keyPattern } = err as { code?: number; keyPattern?: Record<string, unknown> };
    if (code !== 11000) throw err;
    // Another enrollment got the place where the check above could not see it (another panel process).
    if (keyPattern && "local.engine" in keyPattern) {
      return refuseEnrollment(tokenHash, "local-taken", request.role, { message: LOCAL_TAKEN });
    }
    return refuseEnrollment(tokenHash, "key");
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
    ...(request.role === "cloudnet" ? { nodeRole: "cloudnet", networkId: String(taken.network ?? "") } : {}),
    ...(local
      ? { local: true, proxyPort: local.proxyPort, servicePorts: local.servicePorts, memoryMaxMb: local.memoryMaxMb }
      : {}),
  });
  if (taken.network) {
    // A network's CloudNet version begins with its first node; the node's own word follows within a minute.
    await pinAtEnrollment(taken.network.toString(), nodeId).catch((err) =>
      console.warn("[nodes] A network's CloudNet version could not be noted:", err),
    );
  }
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
    role: request.role,
  };
}

// ---------------------------------------------------------------------------
// Revoking
// ---------------------------------------------------------------------------

/**
 * Takes a node's key away: its sessions end at once, its connections close,
 * its waiting orders fail, and it cannot open a session again. Its record
 * stays, with the key, so the key can never be enrolled again.
 *
 * The other nodes of a CloudNet node's network shut its machine out of their
 * WireGuard net, at once and without this waiting for them or failing over
 * them. `told` are those that did already.
 */
export async function revokeNode(nodeId: string, actorId: string, options: { told?: readonly string[] } = {}): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  await connectDB();
  const now = new Date();
  // Every one there is, also while the node has no place in the cluster yet: a change may be giving it one.
  const others = (await othersOf(nodeId)).filter((id) => !options.told?.includes(id.toString()));
  const node = await NodeModel.findOneAndUpdate(
    { _id: nodeId, state: { $in: ["pending", "active"] } },
    { $set: { state: "revoked", revokedAt: now, revokedBy: actorId, ...(others.length > 0 ? { stillPeerOf: others } : {}) } },
    { new: true },
  ).lean<INode>();
  if (!node) throw notFound("Node not found");
  // As its record has it, however the caller wrote it: all that follows goes by the id's text.
  nodeId = node._id.toString();
  if (others.length > 0) {
    // Only here: a panel without a network has no use for it.
    void import("@/lib/networks/cluster-shut-out")
      .then(({ shutOutAt }) => Promise.all(others.map((id) => shutOutAt(id.toString()))))
      .catch((err: unknown) => console.error(`[nodes] The others of the network of ${node.name} were not told it is revoked:`, err));
  }

  await InstallTokenModel.updateMany(
    { node: node._id, usedAt: { $exists: false }, expiresAt: { $gt: now } },
    { $set: { expiresAt: now } },
  );
  endSessions(nodeId);
  dropNode(nodeId, "The node was revoked", true);
  forgetActiveNodeIds();
  closeTransfersOf(nodeId);
  forgetNode(nodeId);
  await audit("NODE_REVOKED", actorId, {
    nodeId,
    nodeName: node.name,
    ...(node.keyFingerprint ? { keyFingerprint: node.keyFingerprint } : {}),
  });
  // Its network's hostname on the panel's router leads nowhere now, unless another node of the network is there (after a move of the panel).
  const here = node.local ? await localNode() : null;
  if (node.local && node.network && !(here?.live && here.networkId === node.network.toString())) {
    await dropLocalRoute(node.network.toString()).catch((err) =>
      console.error(`[nodes] The hostname of the revoked node "${node.name}" could not be taken away:`, err),
    );
  }
  if (roleOf(node) === "cloudnet") {
    await forgetServicesOfNode(nodeId).catch((err) => console.warn("[nodes] The services of a revoked node are still remembered:", err));
    await settleBackupsOfNode(nodeId).catch((err) => console.warn("[nodes] Backups a revoked node was at are not settled yet:", err));
  }
}

/** The active nodes of the same network as `nodeId`; none for a servers node. */
async function othersOf(nodeId: string): Promise<mongoose.Types.ObjectId[]> {
  const node = await NodeModel.findById(nodeId).select("network").lean<Pick<INode, "_id" | "network">>();
  if (!node?.network) return [];
  const others = await NodeModel.find({ _id: { $ne: node._id }, network: node.network, state: "active" })
    .select("_id")
    .lean<Pick<INode, "_id">[]>();
  return others.map((one) => one._id);
}

// ---------------------------------------------------------------------------
// Removing
// ---------------------------------------------------------------------------

/** A copy a restore put on the node that the panel did not see removed (RestoreCopy). */
export interface LeftRestoreCopy {
  location: string;
  size: number;
  serverName: string | null;
  createdAt: string;
}

/** What is left on a node: its servers, backups kept there, and copies restores left there. */
export async function leftOnNode(
  nodeId: string,
): Promise<{ servers: number; backups: number; restoreCopies: LeftRestoreCopy[] }> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  // A record names its host by the id's text: one in another spelling would find nothing on the node.
  nodeId = canonicalObjectId(nodeId) ?? nodeId;
  await connectDB();
  const [servers, backups, restoreCopies] = await Promise.all([
    ServerModel.countDocuments({ host: nodeId }),
    BackupModel.countDocuments({ $or: [{ host: nodeId }, { "copies.host": nodeId }] }),
    restoreCopiesLeft(nodeId),
  ]);
  // Those of a CloudNet node's static services have records of their own.
  return { servers, backups: backups + (await countBackupsOfNode(nodeId)), restoreCopies };
}

/**
 * The restore copies that may still be on the node: what its runner has not
 * removed by itself yet (it does after a day while it runs). Its runner
 * sweeps only while it runs: on a node that is away, revoked or removed, all
 * it may have had when it was last seen (also days before). Only listed: the
 * panel removes none of them.
 */
async function restoreCopiesLeft(nodeId: string): Promise<LeftRestoreCopy[]> {
  const node = await NodeModel.findById(nodeId).select("state lastSeenAt").lean<Pick<INode, "state" | "lastSeenAt">>();
  const runs = node?.state === "active" && isConnected(nodeId, node.lastSeenAt);
  const seen = runs ? Date.now() : lastSeen(nodeId, node?.lastSeenAt);
  const copies = await RestoreCopyModel.find({
    host: nodeId,
    // Never seen: none of them was swept.
    ...(seen === null ? {} : { createdAt: { $gt: new Date(seen - RESTORE_COPY_SWEPT_MS) } }),
  })
    .sort({ createdAt: 1 })
    .lean<IRestoreCopy[]>();
  const ids = copies.map((c) => c.serverId).filter((id): id is mongoose.Types.ObjectId => !!id);
  const names = new Map(
    (await ServerModel.find({ _id: { $in: ids } }).select("name").lean<{ _id: mongoose.Types.ObjectId; name: string }[]>()).map(
      (s) => [s._id.toString(), s.name],
    ),
  );
  return copies.map((c) => ({
    location: c.location,
    size: c.size,
    serverName: c.serverId ? (names.get(c.serverId.toString()) ?? null) : null,
    createdAt: c.createdAt.toISOString(),
  }));
}

export interface NodeRemoval {
  servers: number;
  backups: number;
  /** What removes the runner and its key on the node; null when the panel has no https address. */
  uninstall: string | null;
  /** The same, and the node's data and backup folders with it. */
  purge: string | null;
}

/**
 * Removes a node from the panel (design 6.13): only when no server and no
 * backup is left on it, or when the admin says to leave them there. Its key
 * is revoked first; its record stays as "removed", so the key is never
 * enrolled again and what was left on it is shown as on a removed node. On
 * the node, the uninstall command removes the runner and its key; the data
 * stays unless it is told to purge.
 */
export async function removeNode(
  nodeId: string,
  actorId: string,
  /** `told`: the nodes of its network that have it as a peer no more. */
  options: { leaveData: boolean; leftCluster?: boolean; told?: readonly string[] },
): Promise<NodeRemoval> {
  const left = await leftOnNode(nodeId);
  const node = await NodeModel.findById(nodeId)
    .select("name state role cluster")
    .lean<Pick<INode, "_id" | "name" | "state" | "role" | "cluster">>();
  if (!node || node.state === "removed") throw notFound("Node not found");
  nodeId = node._id.toString();
  // Its network's other nodes have it as a peer: they let go of it first (lib/networks/cluster-remove.ts).
  if (node.cluster && !options.leftCluster) {
    throw new HttpError(409, "This node is in its network's cluster: remove it in the network's Nodes tab", "NODE_IN_CLUSTER");
  }
  if ((left.servers > 0 || left.backups > 0) && !options.leaveData) {
    throw new HttpError(
      409,
      `${left.servers} servers and ${left.backups} backups are on this node: move them, or leave them there`,
      "NODE_NOT_EMPTY",
    );
  }
  const { told = [] } = options;
  if (node.state === "pending" || node.state === "active") await revokeNode(nodeId, actorId, { told });
  const removed = await NodeModel.findOneAndUpdate(
    { _id: nodeId, state: "revoked" },
    {
      $set: { state: "removed", removedAt: new Date(), removedBy: actorId },
      $unset: { update: 1 },
      // One that was revoked before, and these could not be told then.
      ...(told.length > 0 ? { $pull: { stillPeerOf: { $in: told.map((id) => new mongoose.Types.ObjectId(id)) } } } : {}),
    },
  );
  if (!removed) throw conflict("The node changed meanwhile");
  forgetNode(nodeId);
  // An update is logged with its outcome, which nobody hears any more.
  const { update } = removed;
  if (update?.state === "running") {
    await audit("NODE_UPDATED", update.by, {
      nodeId,
      nodeName: node.name,
      result: "failed",
      from: update.fromVersion ?? "",
      ...(roleOf(node) === "cloudnet" ? { to: update.to } : { image: update.to }),
      error: "The node was removed before the update ended",
    });
  }
  await audit("NODE_REMOVED", actorId, {
    nodeId,
    nodeName: node.name,
    servers: left.servers,
    backups: left.backups,
  });
  if (roleOf(node) === "cloudnet") {
    // Once more: a node that was revoked before, when this could not be done.
    await settleBackupsOfNode(nodeId).catch((err) => console.warn("[nodes] Backups a removed node was at are not settled yet:", err));
    return { ...left, uninstall: cloudnetUninstallCommand(), purge: cloudnetUninstallCommand({ purge: true }) };
  }
  const url = panelUrl();
  const command = (flags: string) => (url.ok && roleOf(node) === "servers" ? scriptCommand(url.url, flags) : null);
  return { ...left, uninstall: command("--uninstall"), purge: command("--uninstall --purge") };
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
  /** Where players connect; null until it is set. */
  address: string | null;
  /** The address the runner last connected from, offered for `address`. */
  seenAddress: string | null;
  /** The domain players' hostnames are under; null: no routing here. */
  playersDomain: string | null;
  /** The projects that may place servers on it; null for all. */
  allowedProjects: string[] | null;
  serverCount: number;
  /** Whether its runner called within the last minute, served by this panel or not. */
  connected: boolean;
  /** Whether the panel serves its runner (design 6.13); null before the runner said its version. */
  runnerSupport: RunnerSupport | null;
  /** Whether the panel can order its update, or it is done by hand on the node (a runner from before). */
  updatesItself: boolean;
  /** An update the panel ordered, until the runner is back with it, or that failed. */
  update: { state: "running" | "failed"; at: string; error: string | null } | null;
  /** What the node is for; a node from before roles is a servers node. */
  role: NodeRole;
  /** A CloudNet node's network; null for a servers node (or a network that is gone). */
  network: { id: string; name: string; key: string } | null;
  /** The CloudNet version a CloudNet node's runner said; null until it said one. */
  cloudnetVersion: string | null;
  /** Whether it hardens its servers' containers, as its runner said last; null when it did not say (too old). */
  serverHardening: boolean | null;
  /** The CloudNet node on the panel's own machine (#64): its ports and its memory. Null for every other node. */
  local: { proxyPort: number; servicePorts: [from: number, to: number]; memoryMaxMb: number } | null;
}

export async function listNodes(): Promise<NodeRow[]> {
  await connectDB();
  // An update whose runner never came back is shown as failed.
  await settleRunnerUpdates().catch((err) => console.warn("[nodes] Settling runner updates failed:", err));
  const [docs, counts] = await Promise.all([
    NodeModel.find().sort({ state: 1, name: 1 }).lean<INode[]>(),
    serverCountsByHost(),
  ]);
  const networkIds = [...new Set(docs.flatMap((n) => (n.network ? [n.network.toString()] : [])))];
  const networks = new Map(
    (networkIds.length ? await NetworkModel.find({ _id: { $in: networkIds } }).lean() : []).map((net) => [
      net._id.toString(),
      { id: net._id.toString(), name: net.name, key: net.key },
    ]),
  );
  const here = (await localNode())?.id;
  const order: Record<NodeState, number> = { active: 0, pending: 1, revoked: 2, removed: 3 };
  return docs
    .map((n) => {
      const id = n._id.toString();
      return {
        id,
        name: n.name,
        state: n.state,
        online: n.state === "active" && isOnline(id, n.lastSeenAt),
        connected: n.state === "active" && isConnected(id, n.lastSeenAt),
        runnerVersion: n.runnerVersion ?? null,
        hostname: n.hostname ?? null,
        keyFingerprint: n.keyFingerprint ?? null,
        capacity: n.capacity ?? null,
        capacityAt: n.capacityAt?.toISOString() ?? null,
        lastSeenAt: n.lastSeenAt?.toISOString() ?? null,
        enrolledAt: n.enrolledAt?.toISOString() ?? null,
        createdAt: n.createdAt.toISOString(),
        address: n.address ?? null,
        seenAddress: n.seenAddress ?? null,
        playersDomain: n.playersDomain ?? null,
        allowedProjects: n.allowedProjects ?? null,
        serverCount: counts[id] ?? 0,
        runnerSupport: n.state === "active" ? recordedSupport(n) : null,
        updatesItself: updatesItself(n),
        update: n.update
          ? { state: n.update.state, at: new Date(n.update.at).toISOString(), error: n.update.error ?? null }
          : null,
        role: roleOf(n),
        network: n.network ? (networks.get(n.network.toString()) ?? null) : null,
        cloudnetVersion: n.cloudnetVersion ?? null,
        serverHardening: typeof n.serverHardening === "boolean" ? n.serverHardening : null,
        local:
          id === here && n.local
            ? {
                proxyPort: n.local.proxyPort,
                servicePorts: [n.local.servicePorts[0], n.local.servicePorts[1]] as [number, number],
                memoryMaxMb: n.local.memoryMaxMb,
              }
            : null,
      };
    })
    .filter((n) => n.state !== "removed")
    .sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
}

/** The panel's own machine, first row of the list. */
export async function localHostRow(): Promise<{
  id: string;
  online: true;
  version: string;
  capacity: NodeCapacity | null;
  serverCount: number;
  /** Whether this machine hardens its servers' containers (the panel's own AETHERA_SERVER_HARDENING). */
  serverHardening: boolean;
  /** Whether it takes no servers (AETHERA_LOCAL_HOST=off: a node's runner on it is their host). */
  switchedOff: boolean;
}> {
  const [capacity, counts] = await Promise.all([
    getLocalHost()
      .system.capacity()
      .catch(() => null),
    serverCountsByHost(),
  ]);
  return {
    id: LOCAL_HOST_ID,
    online: true,
    version: APP_VERSION,
    capacity,
    serverCount: counts[LOCAL_HOST_ID] ?? 0,
    serverHardening: serverHardening(),
    switchedOff: localHostOff(),
  };
}

/** The state of one node, for the dialog that waits for it to come online. */
export async function nodeState(nodeId: string): Promise<{ state: NodeState; online: boolean } | null> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) return null;
  await connectDB();
  const n = await NodeModel.findById(nodeId).select("state lastSeenAt").lean<INode>();
  if (!n) return null;
  return { state: n.state, online: n.state === "active" && isOnline(nodeId, n.lastSeenAt) };
}

/** The active servers nodes the panel hears from now (servers work goes to these). */
export async function listNodeIdsOnline(): Promise<string[]> {
  await connectDB();
  const nodes = await NodeModel.find({ state: "active", ...roleFilter("servers") }).select("_id").lean();
  return nodes.map((n) => n._id.toString()).filter((id) => isOnline(id));
}

/**
 * Whether a node is a servers node: its role says so, or it has none (a
 * record from before roles). A CloudNet node is not, nor is a node of a
 * role the panel does not know, nor an id it does not know.
 */
export async function isServersNode(nodeId: string): Promise<boolean> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) return false;
  await connectDB();
  return !!(await NodeModel.exists({ _id: nodeId, ...roleFilter("servers") }));
}

// ---------------------------------------------------------------------------
// Placing servers
// ---------------------------------------------------------------------------

export const NODE_NOT_OPEN = "NODE_NOT_OPEN";

/** Whether a node is open to a project: every project unless it was limited. */
export function isOpenTo(node: Pick<INode, "allowedProjects">, projectKey: string): boolean {
  return node.allowedProjects == null || node.allowedProjects.includes(projectKey);
}

/** A host a server of a project may be placed on, as the wizard shows it. */
export interface HostChoice {
  /** "local", or the node's id. */
  id: string;
  /** The node's name; null for the panel's own machine. */
  name: string | null;
  online: boolean;
  /** Where players connect: the node's address; null where none is set (and for the local host). */
  address: string | null;
  /** As last reported (a node) or asked now (the local host). */
  capacity: NodeCapacity | null;
  capacityAt: string | null;
  /** The domain players' hostnames are under on this host; null: no routing. */
  playersDomain: string | null;
  /** on: routed by name; needs-update: a domain is set but the node's runner is too old to route. */
  routing: "on" | "off" | "needs-update";
}

/** The panel's own machine and every active servers node open to the project. */
export async function hostsOpenTo(projectKey: string): Promise<HostChoice[]> {
  await connectDB();
  const local = await getLocalHost()
    .system.capacity()
    .catch(() => null);
  const docs = await NodeModel.find({ state: "active", ...roleFilter("servers") })
    .sort({ name: 1 })
    .lean<INode[]>();
  const localDomain = localHostOff() ? null : (await getSystemSettings()).playersDomain;
  return [
    // Not when a runner on this machine is its host (see localHostOff).
    ...(localHostOff()
      ? []
      : [
          {
            id: LOCAL_HOST_ID,
            name: null,
            online: true,
            address: null,
            capacity: local,
            capacityAt: null,
            playersDomain: localDomain,
            routing: routingOf(localDomain, ROUTING_PROTOCOL),
          },
        ]),
    ...docs
      .filter((n) => isOpenTo(n, projectKey))
      .map((n) => {
        const id = n._id.toString();
        return {
          id,
          name: n.name,
          online: isOnline(id),
          address: n.address ?? null,
          capacity: n.capacity ?? null,
          capacityAt: n.capacityAt?.toISOString() ?? null,
          playersDomain: n.playersDomain ?? null,
          routing: routingOf(n.playersDomain ?? null, protocolOf(id, n)),
        };
      }),
  ];
}

/** A new server is placed on the panel's own host while it is switched off. */
export const LOCAL_HOST_OFF = "LOCAL_HOST_OFF";

/**
 * The host a new server of the project goes to: the local one (no value),
 * or an active servers node open to the project. Refused for a node that is
 * not one, or a CloudNet node (400), not open to the project (403), or not
 * there now (503: the new server's folder is made on it).
 */
export async function placementFor(
  projectKey: string,
  host: unknown,
  options: { mustBeOnline?: boolean } = {},
): Promise<string | undefined> {
  if (host === undefined || host === null || host === "" || host === LOCAL_HOST_ID) {
    if (localHostOff()) {
      throw new HttpError(409, "This machine's servers are on the node that runs on it: choose a node", LOCAL_HOST_OFF);
    }
    return undefined;
  }
  const nodeId = canonicalObjectId(host);
  if (!nodeId) throw badRequest("Not a host");
  await connectDB();
  const node = await NodeModel.findOne({ _id: nodeId, state: "active", ...roleFilter("servers") })
    .select("allowedProjects")
    .lean<INode>();
  if (!node) throw badRequest("No such node");
  if (!isOpenTo(node, projectKey)) {
    throw new HttpError(403, "This node is not open to the project", NODE_NOT_OPEN);
  }
  if (options.mustBeOnline !== false && !isOnline(nodeId)) {
    throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
  }
  return nodeId;
}

// ---------------------------------------------------------------------------
// A node's settings
// ---------------------------------------------------------------------------

/** A host name or an IP address players can type. */
const ADDRESS = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$|^[0-9a-f:]{2,45}$/i;

/** Whether a text is what players may connect to: a host name or an IP address (a node's `address`). */
export function isPlayersAddress(value: string): boolean {
  return ADDRESS.test(value);
}

/**
 * Sets what players connect to (`address`, "" to clear it), which
 * projects may place servers on the node (`allowedProjects`, null for all)
 * and the domain of its players' hostnames (`playersDomain`, "" to clear it).
 * Only for an active or pending servers node (a CloudNet node has none of
 * these: 409); a project must exist. With `playersDomain`, says how many
 * servers got a new address by it.
 */
export async function updateNode(
  nodeId: string,
  patch: unknown,
  actorId: string,
): Promise<{ changedAddresses?: number }> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  await connectDB();
  // Before anything is checked or saved: the players' domain is saved first, below.
  if (!(await isServersNode(nodeId))) {
    if (!(await NodeModel.exists({ _id: nodeId }))) throw notFound("Node not found");
    throw new HttpError(409, "Only a servers node has these settings", "WRONG_ROLE");
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw badRequest("Not a change");
  const p = patch as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (key !== "address" && key !== "allowedProjects" && key !== "playersDomain") throw badRequest(`A node has no setting "${key.slice(0, 40)}"`);
  }
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};

  if (p.address !== undefined) {
    if (typeof p.address !== "string") throw badRequest("Not an address");
    const address = p.address.trim();
    if (address === "") $unset.address = 1;
    else if (!isPlayersAddress(address)) throw badRequest("Not a host name or IP address");
    else $set.address = address.toLowerCase();
  }

  if (p.allowedProjects !== undefined) {
    if (p.allowedProjects === null) {
      $set.allowedProjects = null;
    } else {
      if (!Array.isArray(p.allowedProjects) || p.allowedProjects.length > 500) throw badRequest("Not a list of projects");
      const keys = [...new Set(p.allowedProjects)];
      if (keys.some((k) => typeof k !== "string" || k.length > 64)) throw badRequest("Not a list of projects");
      await connectDB();
      const known = await ProjectModel.countDocuments({ key: { $in: keys } });
      if (known !== keys.length) throw badRequest("No such project");
      $set.allowedProjects = keys;
    }
  }

  await connectDB();
  // Saved first: what it refuses leaves the other settings as they were.
  const domain = p.playersDomain !== undefined ? await setPlayersDomain(nodeId, p.playersDomain, actorId) : null;
  const result = domain ? { changedAddresses: domain.changedAddresses } : {};
  const update: Record<string, unknown> = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  if (!Object.keys(update).length) return result;
  const changed = await NodeModel.findOneAndUpdate({ _id: nodeId, state: { $in: ["pending", "active"] } }, update);
  if (!changed) throw notFound("Node not found");
  await audit("NODE_CHANGED", actorId, {
    nodeId,
    nodeName: changed.name,
    ...(p.address !== undefined ? { address: $set.address ?? null } : {}),
    ...(p.allowedProjects !== undefined ? { allowedProjects: $set.allowedProjects } : {}),
  });
  return result;
}

/** How many servers each host has: "local" and node ids. */
export async function serverCountsByHost(): Promise<Record<string, number>> {
  await connectDB();
  const rows = await ServerModel.aggregate<{ _id: string | null; n: number }>([
    { $group: { _id: "$host", n: { $sum: 1 } } },
  ]);
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = !row._id || row._id === LOCAL_HOST_ID ? LOCAL_HOST_ID : row._id;
    counts[key] = (counts[key] ?? 0) + row.n;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// A server's host, as pages show it
// ---------------------------------------------------------------------------

/** The node a server is on: its name, where players connect, whether it can be reached now. */
export interface ServerHostView {
  id: string;
  name: string;
  address: string | null;
  reachable: boolean;
  /** Revoked, removed, or no longer known to the panel: it never comes back. */
  removed: boolean;
  /** Its runner calls, but this panel does not serve its version (design 6.13); absent otherwise. */
  runner?: "too-old" | "too-new";
}

/**
 * Whether a node is gone for good: revoked, or the panel has no record of
 * it. Its servers can only be deleted, and their containers stay on that
 * machine, out of the panel's reach.
 */
export async function isRemovedNode(nodeId: string): Promise<boolean> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) return true;
  await connectDB();
  const node = await NodeModel.findById(nodeId).select("state").lean<Pick<INode, "state">>();
  return !node || node.state === "revoked" || node.state === "removed";
}

/** The nodes among these hosts ("local", none, or a node's id), by id. */
export async function nodeViews(hostIds: (string | null | undefined)[]): Promise<Map<string, ServerHostView>> {
  const ids = [...new Set(hostIds.filter((h): h is string => typeof h === "string" && /^[a-f0-9]{24}$/.test(h)))];
  const views = new Map<string, ServerHostView>();
  if (ids.length === 0) return views;
  await connectDB();
  const docs = await NodeModel.find({ _id: { $in: ids } }).select("name address state").lean<INode[]>();
  for (const n of docs) {
    const id = n._id.toString();
    const support = n.state === "active" ? supportOf(id) : null;
    views.set(id, {
      id,
      name: n.name,
      address: n.address ?? null,
      reachable: n.state === "active" && isOnline(id),
      removed: n.state === "revoked" || n.state === "removed",
      ...(support === "too-old" || support === "too-new" ? { runner: support } : {}),
    });
  }
  // A node the panel no longer has a record of: shown, never reachable.
  for (const id of ids) {
    if (!views.has(id)) views.set(id, { id, name: id.slice(-6), address: null, reachable: false, removed: true });
  }
  return views;
}
