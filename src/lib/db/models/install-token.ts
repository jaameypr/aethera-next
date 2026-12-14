import mongoose, { Schema, type Document, type Model } from "mongoose";
import { NODE_ROLES, type NodeRole } from "@/host/protocol/messages";

/**
 * A one-time token that lets a runner enroll as one node. Only the SHA-256
 * of the token is stored; the token itself is shown once, in the install
 * command. It is used at most once and expires 15 minutes after it was made.
 *
 * It is for a node of one role, and only a runner of that role enrolls with
 * it. Tokens from before roles have none: they are for servers nodes.
 */
export interface IInstallToken extends Document {
  _id: mongoose.Types.ObjectId;
  /** SHA-256 of the token, hex. */
  tokenHash: string;
  node: mongoose.Types.ObjectId;
  nodeName: string;
  /** The role of the node it is for; missing on a token from before roles (read it as `role ?? "servers"`). */
  role?: NodeRole;
  /** The network of the CloudNet node it is for. */
  network?: mongoose.Types.ObjectId;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  expiresAt: Date;
  usedAt?: Date;
}

/** How long a used or expired token record is kept (to name it in the log). */
export const INSTALL_TOKEN_KEEP_SECONDS = 7 * 24 * 3600;

const InstallTokenSchema = new Schema<IInstallToken>({
  tokenHash: { type: String, required: true, unique: true, match: /^[a-f0-9]{64}$/ },
  node: { type: Schema.Types.ObjectId, ref: "Node", required: true, index: true },
  nodeName: { type: String, required: true },
  role: { type: String, enum: NODE_ROLES, default: "servers", immutable: true },
  network: { type: Schema.Types.ObjectId, ref: "Network", immutable: true },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date },
});

InstallTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: INSTALL_TOKEN_KEEP_SECONDS });

export const InstallTokenModel: Model<IInstallToken> =
  mongoose.models.InstallToken ||
  mongoose.model<IInstallToken>("InstallToken", InstallTokenSchema);
