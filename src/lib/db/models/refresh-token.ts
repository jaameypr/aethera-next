import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IRefreshToken extends Document {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  jti: string;
  expiresAt: Date;
  revoked: boolean;
  /**
   * Set when the token was exchanged for a successor. Only a token retired
   * this way may be presented again, and only for a short while — see
   * REFRESH_REUSE_GRACE_MS. A token revoked by logout has no rotatedAt.
   */
  rotatedAt?: Date;
  /**
   * The session this token belongs to: the jti of the token the login
   * issued, carried over to every token that one is exchanged for. A logout
   * ends all of them. Absent on tokens issued before sessions were tracked;
   * such a token is the first of its session (see sessionOf).
   */
  familyId?: string;
  /** The jti of the token this one was exchanged for. */
  successorJti?: string;
  /**
   * Whether the login asked to be remembered: decides if the cookie outlives
   * the browser session. Absent on tokens issued before this field existed,
   * which were always refreshed into a persistent cookie.
   */
  persistent?: boolean;
  /** The account's sessionEpoch the session was started at. Absent on tokens from before it existed: 0. */
  sessionEpoch?: number;
}

const RefreshTokenSchema = new Schema<IRefreshToken>({
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  jti: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
  revoked: { type: Boolean, default: false },
  rotatedAt: { type: Date },
  familyId: { type: String, index: true },
  successorJti: { type: String },
  persistent: { type: Boolean },
  sessionEpoch: { type: Number },
});

RefreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshTokenModel: Model<IRefreshToken> =
  mongoose.models.RefreshToken ||
  mongoose.model<IRefreshToken>("RefreshToken", RefreshTokenSchema);
