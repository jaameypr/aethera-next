import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * A copy of a backup archive put on a node for a restore into a server there
 * (backup-copy, copyForRestore: `restores/<uuid>.tar.gz` in the node's backup
 * folder). Written before the copy is sent, removed once the panel removed
 * the copy. One that stays was left by a restore the panel did not see end
 * (the node was away, or the panel stopped): listed with what is left on its
 * node (leftOnNode), as nothing else names it. The runner removes such copies
 * itself after a day (keepBackupFolderClean); a node that is revoked does not.
 */
export interface IRestoreCopy extends Document {
  _id: mongoose.Types.ObjectId;
  /** The node's id. */
  host: string;
  /** Where in the node's backup folder (restoreCopyLocation). */
  location: string;
  /** The server it was restored into, when the restore named one. */
  serverId?: mongoose.Types.ObjectId;
  size: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * How old a copy gets before the runner of a connected node has removed it:
 * its age limit and its interval (host/runner/sweep: RESTORE_COPY_MAX_AGE_MS,
 * SWEEP_EVERY_MS), and an hour more.
 */
export const RESTORE_COPY_SWEPT_MS = (24 + 6 + 1) * 60 * 60_000;

const RestoreCopySchema = new Schema<IRestoreCopy>(
  {
    host: { type: String, required: true, index: true },
    location: { type: String, required: true },
    serverId: { type: Schema.Types.ObjectId },
    size: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export const RestoreCopyModel: Model<IRestoreCopy> =
  mongoose.models.RestoreCopy || mongoose.model<IRestoreCopy>("RestoreCopy", RestoreCopySchema);
