import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * An upload that was cancelled lately: a first piece of it that was on its
 * way when the user cancelled is refused (410) until `expiresAt`, also after
 * the panel restarted. The database removes it itself once it has run out
 * (a TTL index), and upload-tombstones.ts keeps the number of them bounded.
 */
export interface IUploadTombstone extends Document {
  owner: string;
  /** "<kind>:<uploadId>", with the kind of upload-tombstones.ts. */
  key: string;
  expiresAt: Date;
}

const UploadTombstoneSchema = new Schema<IUploadTombstone>(
  {
    owner: { type: String, required: true },
    key: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

UploadTombstoneSchema.index({ owner: 1, key: 1 }, { unique: true });
UploadTombstoneSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const UploadTombstoneModel: Model<IUploadTombstone> =
  mongoose.models.UploadTombstone || mongoose.model<IUploadTombstone>("UploadTombstone", UploadTombstoneSchema);
