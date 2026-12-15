import mongoose, { Schema, type Document, type Model } from "mongoose";
import { NODE_ROLES, type NodeRole } from "@/host/protocol/messages";

/**
 * A machine that runs servers for the panel through a runner (design 5.2).
 *
 * It is added as "pending" with an install token, becomes "active" when its
 * runner enrolls with its own key, and "revoked" when an admin takes its key
 * away, and "removed" when an admin removes it (its key revoked first). A
 * revoked or removed node keeps its record (and frees its name).
 *
 * A node has a role from the day it is added, never changed: "servers" (it
 * runs the panel's servers in Docker) or "cloudnet" (it runs CloudNet, in a
 * network). Records from before roles have none, and `.lean()` reads give
 * them no default: every reader takes a missing role as "servers", and
 * every filter for servers nodes is `role: { $in: ["servers", null] }`
 * (lib/nodes/roles.ts), which a role the panel does not know never matches.
 */

/** Lower case letters, digits and dashes; 1–40 characters; no dash at either end. */
export const NODE_NAME_PATTERN = /^(?:[a-z0-9][a-z0-9-]{0,38}[a-z0-9]|[a-z0-9])$/;
/** Names a node cannot have: the panel's own host is called this. */
export const RESERVED_NODE_NAMES: readonly string[] = ["local"];

/**
 * "removed": taken out of the panel's list by an admin (after its key was
 * revoked). Its record stays, so its key is never enrolled again and the
 * servers and backups left on it are shown as on a removed node.
 */
export const NODE_STATES = ["pending", "active", "revoked", "removed"] as const;
export type NodeState = (typeof NODE_STATES)[number];

export interface NodeDiskSpace {
  total: number;
  free: number;
}

/** What the node last said it has room for (the host's `system.capacity()`). */
export interface NodeCapacity {
  memory: { total: number; free: number };
  cores: number;
  disk: { data: NodeDiskSpace | null; backup: NodeDiskSpace | null };
}

export interface NodeUpdate {
  /** The image the runner was told to run. */
  to: string;
  /** The image it ran before, as far as the panel knew. */
  from?: string;
  fromVersion?: string;
  by: mongoose.Types.ObjectId;
  at: Date;
  state: "running" | "failed";
  error?: string;
}

/**
 * A CloudNet node on the panel's own machine (#64), as its enrollment proved
 * it. The mark belongs to the machine: it counts only while the panel runs in
 * the Docker named here (lib/nodes/local-node.ts), so after a move of the
 * panel the node is one like any other.
 */
export interface NodeLocal {
  /** The id of the Docker the panel ran in when the node enrolled. */
  engine: string;
  /** The panel's names for that machine as a host of servers: "local", and the node id of a servers runner there. */
  hosts: string[];
  proxyPort: number;
  servicePorts: [from: number, to: number];
  memoryMaxMb: number;
  at: Date;
}

/**
 * A CloudNet node's place in its network's cluster (#63).
 *
 * joining: it has an address and maybe a tunnel, its CloudNet is still on
 * its own. member: its CloudNet is in the cluster. leaving: it takes no new
 * services, and is on its way out.
 */
export const NODE_CLUSTER_STATES = ["joining", "member", "leaving"] as const;
export type NodeClusterState = (typeof NODE_CLUSTER_STATES)[number];

export interface NodeCluster {
  state: NodeClusterState;
  /** Its address in the network's range, its own for as long as its record is there. */
  address: string;
  /** Its WireGuard public key, as it said it; the private one never leaves the node. */
  publicKey?: string | null;
  /** Its uniqueId in CloudNet's cluster. */
  cloudnetId?: string | null;
  /** It was away when the cluster changed: it still has the peers and entries of before. */
  outdated: boolean;
}

export interface INode extends Document {
  _id: mongoose.Types.ObjectId;
  name: string;
  state: NodeState;
  /** What the node is for; missing on a record from before roles (read it as `role ?? "servers"`). */
  role?: NodeRole;
  /** The network a CloudNet node belongs to; none for a servers node. */
  network?: mongoose.Types.ObjectId;
  /** The CloudNet version a CloudNet node's runner says it runs (the one its install pinned). */
  cloudnetVersion?: string;
  /** Set at the enrollment of a CloudNet node on the panel's own machine, never after. */
  local?: NodeLocal;
  /** The runner's Ed25519 public key (raw, base64url), bound at enrollment. */
  publicKey?: string;
  keyFingerprint?: string;
  /** As its session said last, or its answer to the panel. */
  runnerVersion?: string;
  /**
   * As it last answered the panel (presence.ts). A session writes
   * runnerVersion before the panel asks: this one still says what ran before.
   */
  askedVersion?: string;
  /** The protocol the runner speaks (messages.ts PROTOCOL); none before it said one. */
  runnerProtocol?: number;
  /** The image the runner's container runs, pinned by digest, as it says. */
  runnerImage?: string;
  /** An update of the runner the panel ordered, until the runner is back with it or it failed. */
  update?: NodeUpdate;
  /** The host name the runner gave at enrollment (shown, never trusted). */
  hostname?: string;
  /** The address players connect to. Set by an admin; empty until then. */
  address?: string;
  /** The domain players' hostnames are under on this node (`<name>.<domain>`); none: no routing. */
  playersDomain?: string;
  /** The domain was cleared: the router is turned off once the node can be told. */
  routingOffPending?: boolean;
  /** The address the runner last connected from, as the panel saw it: offered for `address`. */
  seenAddress?: string;
  /** Where the other nodes of its network reach its WireGuard, set by an admin; else `seenAddress` and the usual port. */
  wireguardEndpoint?: { host: string; port: number };
  /** Its place in its network's cluster; none while it is alone in its network. */
  cluster?: NodeCluster;
  capacity?: NodeCapacity;
  capacityAt?: Date;
  /**
   * Whether the runner makes its servers' containers hardened
   * (AETHERA_SERVER_HARDENING), as it said last (`node.hardening`). Unset: not
   * known, a runner from before the order.
   */
  serverHardening?: boolean;
  /** Projects whose servers may run here; null: every project. */
  allowedProjects: string[] | null;
  lastSeenAt?: Date;
  enrolledAt?: Date;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  revokedAt?: Date;
  revokedBy?: mongoose.Types.ObjectId;
  /**
   * Of a revoked (or removed) node: those of its network that may still have
   * it as a WireGuard peer. Set with the revoke itself; one goes once it said
   * that it has not (lib/networks/cluster-shut-out.ts).
   */
  stillPeerOf?: mongoose.Types.ObjectId[];
  removedAt?: Date;
  removedBy?: mongoose.Types.ObjectId;
}

/** Whether the node is a CloudNet node: only one belongs to a network, and it must. */
function isCloudnet(this: INode): boolean {
  return this.role === "cloudnet";
}

const NodeSchema = new Schema<INode>({
  name: {
    type: String,
    required: true,
    match: NODE_NAME_PATTERN,
    validate: {
      validator: (name: string) => !RESERVED_NODE_NAMES.includes(name),
      message: "This name is reserved",
    },
  },
  state: { type: String, enum: NODE_STATES, default: "pending", required: true },
  // Set when the node is added, never changed after: a runner's orders depend on it.
  role: { type: String, enum: NODE_ROLES, default: "servers", immutable: true },
  // Set with the role, never changed after: a node does not move between
  // networks, and no update puts a network on a servers node.
  network: {
    type: Schema.Types.ObjectId,
    ref: "Network",
    immutable: true,
    required: [isCloudnet, "A CloudNet node belongs to a network"],
  },
  cloudnetVersion: { type: String, maxlength: 64 },
  local: {
    type: new Schema<NodeLocal>(
      {
        engine: { type: String, required: true, maxlength: 128 },
        hosts: { type: [String], required: true },
        proxyPort: { type: Number, required: true },
        servicePorts: { type: [Number], required: true },
        memoryMaxMb: { type: Number, required: true },
        at: { type: Date, required: true },
      },
      { _id: false },
    ),
  },
  publicKey: { type: String },
  keyFingerprint: { type: String },
  runnerVersion: { type: String, maxlength: 64 },
  askedVersion: { type: String, maxlength: 64 },
  runnerProtocol: { type: Number },
  runnerImage: { type: String, maxlength: 400 },
  update: {
    type: new Schema<NodeUpdate>(
      {
        to: { type: String, required: true, maxlength: 400 },
        from: { type: String, maxlength: 400 },
        fromVersion: { type: String, maxlength: 64 },
        by: { type: Schema.Types.ObjectId, ref: "User", required: true },
        at: { type: Date, required: true },
        state: { type: String, enum: ["running", "failed"], required: true },
        error: { type: String, maxlength: 500 },
      },
      { _id: false },
    ),
  },
  hostname: { type: String, maxlength: 253 },
  address: { type: String, maxlength: 253 },
  seenAddress: { type: String, maxlength: 64 },
  wireguardEndpoint: {
    type: new Schema<{ host: string; port: number }>(
      {
        host: { type: String, required: true, maxlength: 45 },
        port: { type: Number, required: true, min: 1, max: 65535 },
      },
      { _id: false },
    ),
  },
  cluster: {
    type: new Schema<NodeCluster>(
      {
        state: { type: String, enum: NODE_CLUSTER_STATES, required: true },
        address: { type: String, required: true, maxlength: 15 },
        publicKey: { type: String, default: null, maxlength: 44 },
        cloudnetId: { type: String, default: null, maxlength: 64 },
        outdated: { type: Boolean, default: false },
      },
      { _id: false },
    ),
  },
  playersDomain: { type: String, maxlength: 189 },
  routingOffPending: { type: Boolean },
  capacity: { type: Schema.Types.Mixed },
  capacityAt: { type: Date },
  serverHardening: { type: Boolean },
  allowedProjects: { type: [String], default: null },
  lastSeenAt: { type: Date },
  enrolledAt: { type: Date },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  createdAt: { type: Date, default: Date.now },
  revokedAt: { type: Date },
  revokedBy: { type: Schema.Types.ObjectId, ref: "User" },
  // No default: most nodes never have it.
  stillPeerOf: { type: [Schema.Types.ObjectId], default: undefined },
  removedAt: { type: Date },
  removedBy: { type: Schema.Types.ObjectId, ref: "User" },
});

// Only a CloudNet node belongs to a network (set on the path: with the
// field's immutable option the inline form does not type-check).
NodeSchema.path("network").validate(isCloudnet, "Only a CloudNet node belongs to a network");

// One live node per name; a revoked node leaves its name free.
NodeSchema.index(
  { name: 1 },
  { unique: true, partialFilterExpression: { state: { $in: ["pending", "active"] } } },
);
// A players' domain belongs to one live node.
NodeSchema.index(
  { playersDomain: 1 },
  {
    unique: true,
    partialFilterExpression: { state: { $in: ["pending", "active"] }, playersDomain: { $type: "string" } },
  },
);
// The nodes of a network.
NodeSchema.index({ network: 1, state: 1 }, { partialFilterExpression: { network: { $type: "objectId" } } });
// Two nodes of one network never have one address in its range.
NodeSchema.index(
  { network: 1, "cluster.address": 1 },
  { unique: true, partialFilterExpression: { "cluster.address": { $type: "string" } } },
);
// One live CloudNet node beside the panel: one per Docker the panel ran in.
NodeSchema.index(
  { "local.engine": 1 },
  {
    unique: true,
    partialFilterExpression: { state: { $in: ["pending", "active"] }, "local.engine": { $type: "string" } },
  },
);
// A key belongs to one node, ever.
NodeSchema.index({ publicKey: 1 }, { unique: true, partialFilterExpression: { publicKey: { $type: "string" } } });

export const NodeModel: Model<INode> =
  mongoose.models.Node || mongoose.model<INode>("Node", NodeSchema);
