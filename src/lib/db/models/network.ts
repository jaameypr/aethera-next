import mongoose, { Schema, type Document, type Model } from "mongoose";
import { isClusterRange } from "@/host/protocol/cluster";
import { NETWORK_KEY, NETWORK_KEY_MAX, NETWORK_KEY_MIN, networkKeyProblem } from "@/lib/networks/keys";
import { BACKUP_DAYS_MAX, BACKUP_KEEP_MAX, type BackupRule } from "@/lib/networks/network-backup-types";
import { NETWORK_ROLES, type NetworkMemberRole } from "@/lib/networks/permissions";

/**
 * A CloudNet network (design 6.1, 6.10): the record CloudNet nodes belong
 * to, with an owner and members with roles, like a project. Its nodes are
 * one CloudNet cluster over a WireGuard net of their own once there is more
 * than one (#63, `cluster`).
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
  /** What it does now, as the node said it last; "backup": it waits for one there, or was left out for it (skipped). */
  step?: "backup" | "download" | "stop" | "start" | "back";
  /** Since when a backup is in its way. */
  busySince?: Date;
  /** Why it failed, and whether CloudNet runs there again as the version before. */
  error?: string;
  back?: boolean;
  /** Static services that ran before it and did not start again: to start by hand. */
  missing?: string[];
  /** CloudNet did not say which ran before it, so none is named. */
  unread?: boolean;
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

/** What is done to a network's cluster, one at a time (lib/networks/cluster-job.ts). */
export const CLUSTER_JOB_KINDS = ["connect", "apply", "remove", "standalone"] as const;
export type ClusterJobKind = (typeof CLUSTER_JOB_KINDS)[number];

export interface ClusterJob {
  /** A random id: who holds it may go on; a job taken over by another has a new one. */
  id: string;
  kind: ClusterJobKind;
  /** The node it is about; its name stays readable once the node is removed. None for "apply". */
  nodeId: mongoose.Types.ObjectId | null;
  nodeName: string;
  step: string;
  state: "running" | "failed" | "done";
  by: mongoose.Types.ObjectId;
  startedAt: Date;
  /** Written again every few seconds while it runs: one that stopped is of a panel that was restarted. */
  beat: Date;
  /** What a person said while it waits for services to go: not to wait, or to stay. */
  asked: "now" | "cancel" | null;
  /** Why it failed, as a code, and the names of the nodes it is about. */
  error: string | null;
  errorNodes: string[];
  /** Tasks that only a node removed by it could run (cluster-cloudnet.ts). */
  orphans?: OrphanTask[];
  /** It ended, and someone who manages nodes put what came of it away: nobody is shown it any more. */
  dismissed?: boolean;
}

/** A task whose every node (`gone`, by CloudNet's names of them) has left the cluster. */
export interface OrphanTask {
  task: string;
  gone: string[];
}

export interface NetworkCluster {
  /** The network's own private range (a /24); none before its second node. No other network has it. */
  range?: string | null;
  /** The host number the next node gets in the range. It only grows: an address is never given twice. */
  nextHost: number;
  job?: ClusterJob | null;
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
  /**
   * The hostname the panel's router passes on to the proxy of this network's
   * node on the panel's own machine (#64): its first label, as a server's.
   * Set only through local-route.service.ts, which keeps it apart from the
   * servers' names; it counts only while that node is there.
   */
  localRoute?: { name: string; proxyProtocol: boolean };
  /** What is kept of each static service's backups. Missing on a record from before #61: no limit. */
  backupRule?: BackupRule;
  cloudnetUpdate?: INetworkCloudnetUpdate;
  /** The WireGuard net and the cluster of its nodes; none while it never had a second one (#63). */
  cluster?: NetworkCluster;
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
    step: { type: String, enum: ["backup", "download", "stop", "start", "back"] },
    busySince: { type: Date },
    error: { type: String, maxlength: 500 },
    back: { type: Boolean },
    missing: { type: [String], default: undefined },
    unread: { type: Boolean },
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

const ClusterJobSchema = new Schema<ClusterJob>(
  {
    id: { type: String, required: true },
    kind: { type: String, enum: CLUSTER_JOB_KINDS, required: true },
    nodeId: { type: Schema.Types.ObjectId, ref: "Node", default: null },
    nodeName: { type: String, default: "" },
    step: { type: String, required: true, maxlength: 32 },
    state: { type: String, enum: ["running", "failed", "done"], required: true },
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    startedAt: { type: Date, required: true },
    beat: { type: Date, required: true },
    asked: { type: String, enum: ["now", "cancel", null], default: null },
    error: { type: String, default: null, maxlength: 64 },
    errorNodes: { type: [String], default: [] },
    orphans: {
      type: [new Schema<OrphanTask>({ task: { type: String, required: true }, gone: { type: [String], default: [] } }, { _id: false })],
      default: [],
    },
    dismissed: { type: Boolean, default: false },
  },
  { _id: false },
);

const NetworkClusterSchema = new Schema<NetworkCluster>(
  {
    range: { type: String, default: null, validate: (range: unknown) => range === null || isClusterRange(range) },
    nextHost: { type: Number, default: 1, min: 1 },
    job: { type: ClusterJobSchema, default: null },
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
    localRoute: {
      type: new Schema({ name: { type: String, required: true }, proxyProtocol: { type: Boolean, required: true } }, { _id: false }),
    },
    backupRule: {
      type: new Schema<BackupRule>(
        {
          keep: { type: Number, default: null, min: 1, max: BACKUP_KEEP_MAX },
          days: { type: Number, default: null, min: 1, max: BACKUP_DAYS_MAX },
        },
        { _id: false },
      ),
      default: undefined,
    },
    cloudnetUpdate: { type: CloudnetUpdateSchema },
    cluster: { type: NetworkClusterSchema },
  },
  { timestamps: true },
);

NetworkSchema.index({ key: 1 }, { unique: true });
// The networks a user is a member of (the list, the nav entry, access).
NetworkSchema.index({ "members.userId": 1 });
NetworkSchema.index({ owner: 1 });
// A range belongs to one network of the panel.
NetworkSchema.index({ "cluster.range": 1 }, { unique: true, partialFilterExpression: { "cluster.range": { $type: "string" } } });

export const NetworkModel: Model<INetwork> =
  mongoose.models.Network || mongoose.model<INetwork>("Network", NetworkSchema);
