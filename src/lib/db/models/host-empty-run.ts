import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * A run of "empty this host" (design 6.7): every server of a host moves to
 * one target, one after another, and the backups of deleted servers that lie
 * on the host go with them. One confirmation at the end covers everything the
 * run moved (see host-empty.service).
 */

export const EMPTY_RUN_STATES = [
  "running",
  /** A stop was asked for: the run ends after the server it moves now. */
  "stopping",
  /** Stopped between two servers; what it moved waits for the confirmation. */
  "stopped",
  /** Every item was handled; what it moved waits for the confirmation. */
  "done",
  /** The panel restarted during the run. */
  "interrupted",
  "confirming",
  "confirmed",
] as const;
export type EmptyRunState = (typeof EMPTY_RUN_STATES)[number];

export const EMPTY_ITEM_STATES = ["waiting", "moving", "moved", "failed", "skipped"] as const;
export type EmptyItemState = (typeof EMPTY_ITEM_STATES)[number];

export interface IEmptyRunItem {
  kind: "server" | "backup";
  /** The server's or the backup's id. */
  refId: mongoose.Types.ObjectId;
  name: string;
  projectKey?: string;
  state: EmptyItemState;
  reason?: string;
  /** The server's move. */
  moveId?: mongoose.Types.ObjectId;
  /** A backup of a deleted server: where it was and where it goes. */
  fromPath?: string;
  toPath?: string;
  size?: number;
  sha256?: string;
  /** The copy on the target was made and checked. */
  copied?: boolean;
  /** The archive left on the source was removed after the confirmation. */
  removed?: boolean;
}

export interface IHostEmptyRun extends Document {
  _id: mongoose.Types.ObjectId;
  from: string;
  to: string;
  startedBy: mongoose.Types.ObjectId;
  state: EmptyRunState;
  driver?: string;
  items: IEmptyRunItem[];
  confirmedBy?: mongoose.Types.ObjectId;
  confirmedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ItemSchema = new Schema<IEmptyRunItem>(
  {
    kind: { type: String, enum: ["server", "backup"], required: true },
    refId: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true },
    projectKey: { type: String },
    state: { type: String, enum: EMPTY_ITEM_STATES, required: true },
    reason: { type: String },
    moveId: { type: Schema.Types.ObjectId },
    fromPath: { type: String },
    toPath: { type: String },
    size: { type: Number },
    sha256: { type: String },
    copied: { type: Boolean },
    removed: { type: Boolean },
  },
  { _id: false },
);

const HostEmptyRunSchema = new Schema<IHostEmptyRun>(
  {
    from: { type: String, required: true, index: true },
    to: { type: String, required: true },
    startedBy: { type: Schema.Types.ObjectId, required: true },
    state: { type: String, enum: EMPTY_RUN_STATES, required: true, index: true },
    driver: { type: String },
    items: { type: [ItemSchema], default: [] },
    confirmedBy: { type: Schema.Types.ObjectId },
    confirmedAt: { type: Date },
    finishedAt: { type: Date },
  },
  { timestamps: true },
);

export const HostEmptyRunModel: Model<IHostEmptyRun> =
  mongoose.models.HostEmptyRun || mongoose.model<IHostEmptyRun>("HostEmptyRun", HostEmptyRunSchema);
