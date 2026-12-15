import mongoose, { Schema, type Document, type Model } from "mongoose";
import { SAVE_STATES, TASK_NAME_MAX, type SaveState } from "@/host/protocol/cloudnet-files";
import { SERVICE_NAME_MAX } from "./network-service";

/**
 * A backup of a static service of a CloudNet network (#61). The archive is
 * on the service's node and named by this record's id; the record says what
 * it is. It is kept apart from a server's backups (backup.ts): those belong
 * to a project, are made of chosen parts of a server and can be shared.
 */

/** "missing": it was there, and the node has it no more. */
export const NETWORK_BACKUP_STATES = ["creating", "ready", "failed", "missing"] as const;
export type NetworkBackupState = (typeof NETWORK_BACKUP_STATES)[number];

/** "unknown": the panel was stopped, or the node went away, before it was told how the restore ended. */
export const NETWORK_RESTORE_STATES = ["running", "done", "failed", "unknown"] as const;
export type NetworkRestoreState = (typeof NETWORK_RESTORE_STATES)[number];

export interface INetworkBackupRestore {
  state: NetworkRestoreState;
  at: Date;
  by: mongoose.Types.ObjectId;
  /** Whether the service runs again: not when it did not run before, and not when it could not be started. */
  started: boolean | null;
  error: string | null;
  /** What the node gave up on (RestoreLeft); null: nothing, or it is still at it. */
  left: { start: boolean; maintenance: string | null } | null;
}

export interface INetworkBackup extends Document {
  _id: mongoose.Types.ObjectId;
  network: mongoose.Types.ObjectId;
  /** CloudNet's name of the service, which is its folder's. */
  service: string;
  /** The node the archive is on. */
  node: mongoose.Types.ObjectId;
  /** Null for one the node kept and the panel knew nothing of. */
  createdBy: mongoose.Types.ObjectId | null;
  state: NetworkBackupState;
  /** Why it failed: a code. */
  error: string | null;
  /** Of the archive; the rest is what the node said of it. All 0 or null until it is ready. */
  size: number;
  bytes: number;
  entries: number;
  skipped: number;
  cut: number;
  saved: SaveState | null;
  /** The last time it was put back into its service. */
  restore: INetworkBackupRestore | null;
  createdAt: Date;
}

const RestoreSchema = new Schema<INetworkBackupRestore>(
  {
    state: { type: String, enum: NETWORK_RESTORE_STATES, required: true },
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    started: { type: Boolean, default: null },
    error: { type: String, default: null, maxlength: 64 },
    left: {
      type: new Schema(
        { start: { type: Boolean, required: true }, maintenance: { type: String, default: null, maxlength: TASK_NAME_MAX } },
        { _id: false },
      ),
      default: null,
    },
  },
  { _id: false },
);

const NetworkBackupSchema = new Schema<INetworkBackup>({
  network: { type: Schema.Types.ObjectId, ref: "Network", required: true, immutable: true },
  service: { type: String, required: true, maxlength: SERVICE_NAME_MAX, immutable: true },
  node: { type: Schema.Types.ObjectId, ref: "Node", required: true, immutable: true },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  state: { type: String, enum: NETWORK_BACKUP_STATES, required: true },
  error: { type: String, default: null, maxlength: 64 },
  size: { type: Number, default: 0 },
  bytes: { type: Number, default: 0 },
  entries: { type: Number, default: 0 },
  skipped: { type: Number, default: 0 },
  cut: { type: Number, default: 0 },
  saved: { type: String, enum: [...SAVE_STATES, null], default: null },
  restore: { type: RestoreSchema, default: null },
  createdAt: { type: Date, default: Date.now, immutable: true },
});

NetworkBackupSchema.index({ network: 1, service: 1, createdAt: -1 });
// One at a time of a service, whoever asks.
NetworkBackupSchema.index({ network: 1, service: 1 }, { name: "one_creating", unique: true, partialFilterExpression: { state: "creating" } });
NetworkBackupSchema.index({ node: 1 });

export const NetworkBackupModel: Model<INetworkBackup> =
  mongoose.models.NetworkBackup || mongoose.model<INetworkBackup>("NetworkBackup", NetworkBackupSchema);
