import mongoose, { Schema, type Document, type Model } from "mongoose";
import { SHA256_HEX } from "@/lib/utils/backup-checksum";

export type BackupComponent = "world" | "config" | "mods" | "plugins" | "datapacks";
export type BackupStatus = "pending" | "in_progress" | "completed" | "failed";
export type BackupStrategy = "sync" | "async" | "import";

/** A place an archive is kept besides its own: as `host` and `path` of a backup. */
export interface BackupCopy {
  host?: string;
  path: string;
  size: number;
  createdAt: Date;
}

export interface IBackup extends Document {
  _id: mongoose.Types.ObjectId;
  serverId: mongoose.Types.ObjectId;
  name: string;
  filename: string;
  path: string;
  size: number;
  components: BackupComponent[];
  status: BackupStatus;
  strategy: BackupStrategy;
  /**
   * The host the archive is on. No value means the local host. A backup keeps
   * its host when its server is deleted.
   */
  host?: string;
  /**
   * More places the same archive is kept, besides `host` and `path`: a copy
   * on another host. Readers take the first place they can reach, a delete
   * removes every one (lib/hosts, backupPlaces). Nothing writes it yet.
   */
  copies?: BackupCopy[];
  /**
   * SHA-256 (64 lowercase hex) of the archive as it was made or imported.
   * Every copy to another host, every download and every restore checks the
   * archive's bytes against it. A record of before has none, and nothing is
   * checked for it.
   */
  sha256?: string;
  /**
   * When the checksum of a completed archive without one could not be worked
   * out (its file gone, outside the backup folder, unreadable): that was said
   * once, and the pass at each start of the panel tries again without saying
   * it again. Gone once a checksum is kept.
   */
  checksumMissedAt?: Date;
  jobId?: string;
  shareUrl?: string;
  shareId?: string;
  errorMessage?: string;
  /**
   * Set to true immediately after "save-off" is sent to the Minecraft server.
   * Cleared once "save-on" has been successfully re-issued. Used as the
   * recovery signal on startup so saves are never permanently disabled.
   */
  saveOffIssued?: boolean;
  /**
   * A backup on a node that failed while the node could not be reached: what
   * its job made there may still be on the node. It is removed when the node
   * is back (see backup-settle).
   */
  archiveLeft?: boolean;
  /**
   * SHA-256 of the one-time token the async-backups module must present when
   * it reports the outcome of this backup. Not selected by default, removed
   * once the callback was accepted.
   */
  callbackTokenHash?: string;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
}

const BackupSchema = new Schema<IBackup>({
  serverId: { type: Schema.Types.ObjectId, ref: "Server", required: true },
  name: { type: String, required: true, trim: true },
  filename: { type: String, required: true },
  path: { type: String, required: true },
  size: { type: Number, default: 0 },
  components: [{ type: String, enum: ["world", "config", "mods", "plugins", "datapacks"] }],
  status: { type: String, enum: ["pending", "in_progress", "completed", "failed"], default: "completed" },
  strategy: { type: String, enum: ["sync", "async", "import"], default: "sync" },
  host: { type: String },
  copies: {
    type: [
      new Schema<BackupCopy>(
        {
          host: { type: String },
          path: { type: String, required: true },
          size: { type: Number, default: 0 },
          createdAt: { type: Date, default: Date.now },
        },
        { _id: false },
      ),
    ],
    // A record without copies has no field at all, as before.
    default: undefined,
  },
  sha256: { type: String, match: SHA256_HEX },
  checksumMissedAt: { type: Date },
  jobId: { type: String },
  shareUrl: { type: String },
  shareId: { type: String },
  errorMessage: { type: String },
  saveOffIssued: { type: Boolean, default: false },
  archiveLeft: { type: Boolean },
  callbackTokenHash: { type: String, select: false },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  createdAt: { type: Date, default: Date.now },
});

BackupSchema.index({ serverId: 1, createdAt: -1 });
BackupSchema.index({ jobId: 1 }, { sparse: true });
// Enforce one active backup per server at the DB level. Attempting to insert a
// second "pending" or "in_progress" backup for the same server yields E11000,
// which the service converts to a 409 Conflict response.
BackupSchema.index(
  { serverId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["pending", "in_progress"] } },
    name: "unique_active_backup_per_server",
  },
);

export const BackupModel: Model<IBackup> =
  mongoose.models.Backup || mongoose.model<IBackup>("Backup", BackupSchema);
