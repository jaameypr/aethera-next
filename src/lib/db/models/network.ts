import mongoose, { Schema, type Document, type Model } from "mongoose";
import { NETWORK_KEY, NETWORK_KEY_MAX, NETWORK_KEY_MIN, networkKeyProblem } from "@/lib/networks/keys";
import { NETWORK_ROLES, type NetworkMemberRole } from "@/lib/networks/permissions";

/**
 * A CloudNet network (design 6.1, 6.10): the record CloudNet nodes belong
 * to, with an owner and members with roles, like a project. Until clusters
 * (#63) a network has one live node (the partial unique index on
 * nodes.network).
 *
 * There is no migration for the fields #57 added: #56 is unreleased, and
 * readers default a missing field (description "", members [], clusterId
 * and cloudnetVersion null).
 */

// The key's rule is in one place (keys.ts); the record asks it as well.
export { NETWORK_KEY, NETWORK_KEY_MIN, NETWORK_KEY_MAX };
export const NETWORK_NAME_MAX = 40;
export const NETWORK_DESCRIPTION_MAX = 500;

/** A member of a network and its role. The owner is never one. */
export interface INetworkMember {
  userId: mongoose.Types.ObjectId;
  role: NetworkMemberRole;
  addedAt: Date;
}

/** A node in an update of the network's CloudNet (#65): one after another, in this order. */
export interface INetworkUpdateNode {
  nodeId: string;
  name: string;
  state: "waiting" | "running" | "done" | "failed" | "skipped";
  /** The id of the node's order, by which its end is told from another update's; and when it was given. */
  orderId?: string;
  orderedAt?: Date;
  /** What it does now, as the node said it last. */
  step?: "download" | "stop" | "start" | "back";
  /** Why it failed, and whether CloudNet runs there again as the version before. */
  error?: string;
  back?: boolean;
  /** Static services that ran before it and did not start again: to start by hand. */
  missing?: string[];
}

/** The network's last update of CloudNet, or the one under way (lib/networks/cloudnet-update.ts). */
export interface INetworkCloudnetUpdate {
  to: string;
  from: string | null;
  by: mongoose.Types.ObjectId;
  at: Date;
  state: "running" | "done" | "failed";
  endedAt?: Date;
  nodes: INetworkUpdateNode[];
}

export interface INetwork extends Document {
  _id: mongoose.Types.ObjectId;
  /** Shown; trimmed, 1–40 characters. */
  name: string;
  /** NETWORK_KEY, 2–32 characters; one network per key, never changed. */
  key: string;
  /** Shown; trimmed, at most 500 characters. */
  description: string;
  owner: mongoose.Types.ObjectId;
  members: INetworkMember[];
  /**
   * The CloudNet cluster id the network's nodes share. CloudNet nodes trust
   * each other by it (and the IP whitelist), so it is a secret: never read
   * unless selected with "+clusterId", never in an answer, never changed.
   * Null on a record from before #57 (#63 fills it).
   */
  clusterId: string | null;
  /**
   * The CloudNet version the network is pinned to: the installer's when its
   * first node enrolls, then what its updates put there, or what its nodes
   * say when that was done on them (lib/networks/cloudnet-version.ts). Null
   * on a record from before #57 until a node says one.
   */
  cloudnetVersion: string | null;
  cloudnetUpdate?: INetworkCloudnetUpdate;
  createdAt: Date;
  updatedAt: Date;
}

const NetworkMemberSchema = new Schema<INetworkMember>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    role: { type: String, enum: NETWORK_ROLES, required: true },
    addedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const UpdateNodeSchema = new Schema<INetworkUpdateNode>(
  {
    nodeId: { type: String, required: true },
    name: { type: String, required: true },
    state: { type: String, enum: ["waiting", "running", "done", "failed", "skipped"], required: true },
    orderId: { type: String },
    orderedAt: { type: Date },
    step: { type: String, enum: ["download", "stop", "start", "back"] },
    error: { type: String, maxlength: 500 },
    back: { type: Boolean },
    missing: { type: [String], default: undefined },
  },
  { _id: false },
);

const CloudnetUpdateSchema = new Schema<INetworkCloudnetUpdate>(
  {
    to: { type: String, required: true },
    from: { type: String, default: null },
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, required: true },
    state: { type: String, enum: ["running", "done", "failed"], required: true },
    endedAt: { type: Date },
    nodes: { type: [UpdateNodeSchema], required: true },
  },
  { _id: false },
);

const NetworkSchema = new Schema<INetwork>(
  {
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: NETWORK_NAME_MAX },
    key: {
      type: String,
      required: true,
      validate: { validator: (key: string) => networkKeyProblem(key) === null, message: "Not a network key" },
      minlength: NETWORK_KEY_MIN,
      maxlength: NETWORK_KEY_MAX,
      immutable: true,
    },
    description: { type: String, trim: true, maxlength: NETWORK_DESCRIPTION_MAX, default: "" },
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
    members: { type: [NetworkMemberSchema], default: [] },
    // Set by createNetwork (randomUUID); no schema default, so a record from
    // before #57 reads as missing, not as a new id made up on each read.
    clusterId: { type: String, default: null, select: false, immutable: true },
    cloudnetVersion: { type: String, default: null },
    cloudnetUpdate: { type: CloudnetUpdateSchema },
  },
  { timestamps: true },
);

NetworkSchema.index({ key: 1 }, { unique: true });
// The networks a user is a member of (the list, the nav entry, access).
NetworkSchema.index({ "members.userId": 1 });
NetworkSchema.index({ owner: 1 });

export const NetworkModel: Model<INetwork> =
  mongoose.models.Network || mongoose.model<INetwork>("Network", NetworkSchema);
