import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * A static service of a CloudNet network (#59): what its backups and its
 * entries in the log are attached to. Made the first time the panel sees the
 * service, and kept when CloudNet no longer lists it: CloudNet lets go of a
 * service that stops, but a static one keeps its files on the node.
 *
 * A rotating service is never stored: it is made new each time, and another
 * one has its name tomorrow.
 */
export interface INetworkService extends Document {
  _id: mongoose.Types.ObjectId;
  network: mongoose.Types.ObjectId;
  /** CloudNet's name of it ("Survival-1"), one per network. */
  name: string;
  /** Its task: the game mode. */
  task: string;
  /** The panel's id of the node it was last seen on, where its files are; null when that is not known. */
  node: mongoose.Types.ObjectId | null;
  firstSeenAt: Date;
}

export const SERVICE_NAME_MAX = 120;

const NetworkServiceSchema = new Schema<INetworkService>({
  network: { type: Schema.Types.ObjectId, ref: "Network", required: true, immutable: true },
  name: { type: String, required: true, maxlength: SERVICE_NAME_MAX, immutable: true },
  task: { type: String, required: true, maxlength: SERVICE_NAME_MAX },
  node: { type: Schema.Types.ObjectId, ref: "Node", default: null },
  firstSeenAt: { type: Date, default: Date.now, immutable: true },
});

NetworkServiceSchema.index({ network: 1, name: 1 }, { unique: true });

export const NetworkServiceModel: Model<INetworkService> =
  mongoose.models.NetworkService || mongoose.model<INetworkService>("NetworkService", NetworkServiceSchema);
