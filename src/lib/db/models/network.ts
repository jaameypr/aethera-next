import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * A CloudNet network (design 6.10): the minimal record a CloudNet node
 * belongs to. #56 makes one in the "Add node" dialog; its pages and the
 * `networks.*` permissions come with #57. Until clusters (#63) a network has
 * one live node (the partial unique index on nodes.network).
 */

/** A project key's rule: lower-case letters and digits, in groups joined by single dashes. */
export const NETWORK_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NETWORK_KEY_MIN = 2;
export const NETWORK_KEY_MAX = 32;
export const NETWORK_NAME_MAX = 40;

export interface INetwork extends Document {
  _id: mongoose.Types.ObjectId;
  /** Shown; trimmed, 1–40 characters. */
  name: string;
  /** NETWORK_KEY, 2–32 characters; one network per key, never changed. */
  key: string;
  owner: mongoose.Types.ObjectId;
  createdAt: Date;
}

const NetworkSchema = new Schema<INetwork>({
  name: { type: String, required: true, trim: true, minlength: 1, maxlength: NETWORK_NAME_MAX },
  key: {
    type: String,
    required: true,
    match: NETWORK_KEY,
    minlength: NETWORK_KEY_MIN,
    maxlength: NETWORK_KEY_MAX,
    immutable: true,
  },
  owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
  createdAt: { type: Date, default: Date.now },
});

NetworkSchema.index({ key: 1 }, { unique: true });

export const NetworkModel: Model<INetwork> =
  mongoose.models.Network || mongoose.model<INetwork>("Network", NetworkSchema);
