import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * A machine that runs servers for the panel through a runner (design 5.2).
 *
 * It is added as "pending" with an install token, becomes "active" when its
 * runner enrolls with its own key, and "revoked" when an admin takes its key
 * away, and "removed" when an admin removes it (its key revoked first). A
 * revoked or removed node keeps its record (and frees its name).
 *
 * A later epic (CloudNet) gives a node a role. Nothing here assumes there is
 * none: a new field can be added with a default.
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

export interface INode extends Document {
  _id: mongoose.Types.ObjectId;
  name: string;
  state: NodeState;
  /** The runner's Ed25519 public key (raw, base64url), bound at enrollment. */
  publicKey?: string;
  keyFingerprint?: string;
  runnerVersion?: string;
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
  removedAt?: Date;
  removedBy?: mongoose.Types.ObjectId;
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
  publicKey: { type: String },
  keyFingerprint: { type: String },
  runnerVersion: { type: String, maxlength: 64 },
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
  removedAt: { type: Date },
  removedBy: { type: Schema.Types.ObjectId, ref: "User" },
});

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
// A key belongs to one node, ever.
NodeSchema.index({ publicKey: 1 }, { unique: true, partialFilterExpression: { publicKey: { $type: "string" } } });

export const NodeModel: Model<INode> =
  mongoose.models.Node || mongoose.model<INode>("Node", NodeSchema);
