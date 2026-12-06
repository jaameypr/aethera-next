import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * A machine that runs servers for the panel through a runner (design 5.2).
 *
 * It is added as "pending" with an install token, becomes "active" when its
 * runner enrolls with its own key, and "revoked" when an admin takes its key
 * away. A revoked node keeps its record (and frees its name); removing a node
 * comes later.
 *
 * A later epic (CloudNet) gives a node a role. Nothing here assumes there is
 * none: a new field can be added with a default.
 */

/** Lower case letters, digits and dashes; 1–40 characters; no dash at either end. */
export const NODE_NAME_PATTERN = /^(?:[a-z0-9][a-z0-9-]{0,38}[a-z0-9]|[a-z0-9])$/;
/** Names a node cannot have: the panel's own host is called this. */
export const RESERVED_NODE_NAMES: readonly string[] = ["local"];

export const NODE_STATES = ["pending", "active", "revoked"] as const;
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

export interface INode extends Document {
  _id: mongoose.Types.ObjectId;
  name: string;
  state: NodeState;
  /** The runner's Ed25519 public key (raw, base64url), bound at enrollment. */
  publicKey?: string;
  keyFingerprint?: string;
  runnerVersion?: string;
  /** The host name the runner gave at enrollment (shown, never trusted). */
  hostname?: string;
  /** The address players connect to. Set by an admin; empty until then. */
  address?: string;
  /** The address the runner last connected from, as the panel saw it: offered for `address`. */
  seenAddress?: string;
  capacity?: NodeCapacity;
  capacityAt?: Date;
  /** Projects whose servers may run here; null: every project. */
  allowedProjects: string[] | null;
  lastSeenAt?: Date;
  enrolledAt?: Date;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  revokedAt?: Date;
  revokedBy?: mongoose.Types.ObjectId;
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
  hostname: { type: String, maxlength: 253 },
  address: { type: String, maxlength: 253 },
  seenAddress: { type: String, maxlength: 64 },
  capacity: { type: Schema.Types.Mixed },
  capacityAt: { type: Date },
  allowedProjects: { type: [String], default: null },
  lastSeenAt: { type: Date },
  enrolledAt: { type: Date },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  createdAt: { type: Date, default: Date.now },
  revokedAt: { type: Date },
  revokedBy: { type: Schema.Types.ObjectId, ref: "User" },
});

// One live node per name; a revoked node leaves its name free.
NodeSchema.index(
  { name: 1 },
  { unique: true, partialFilterExpression: { state: { $in: ["pending", "active"] } } },
);
// A key belongs to one node, ever.
NodeSchema.index({ publicKey: 1 }, { unique: true, partialFilterExpression: { publicKey: { $type: "string" } } });

export const NodeModel: Model<INode> =
  mongoose.models.Node || mongoose.model<INode>("Node", NodeSchema);
