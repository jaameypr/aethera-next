import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * The panel's own identity towards its runners: one document.
 *
 * Its Ed25519 key signs every order and every new panel address; a runner
 * pins the public half at enrollment. The private half is sealed (AES-256-GCM)
 * under a key derived from JWT_SECRET, so it is of no use without `.env`.
 * Database and `.env` both travel when the panel moves (design 6.9).
 *
 * It is made the first time a node needs it: an installation without nodes
 * never has one.
 */
export interface IPanelIdentity extends Document {
  /** Always "panel": there is one. */
  key: string;
  publicKey: string;
  /** iv, tag and ciphertext of the PKCS#8 private key, base64url, joined by ".". */
  sealedPrivateKey: string;
  /** Only ever grows; a restore of the panel raises it (design 6.9). */
  generation: number;
  /** A random id of this installation, carried by the install script. */
  panelId: string;
  /**
   * The highest order id handed out to a panel process: each takes a block
   * above it. Order ids grow across restarts whatever the clock says.
   */
  orderIdsTo: number;
  createdAt: Date;
}

const PanelIdentitySchema = new Schema<IPanelIdentity>({
  key: { type: String, required: true, unique: true, enum: ["panel"] },
  publicKey: { type: String, required: true },
  sealedPrivateKey: { type: String, required: true },
  generation: { type: Number, required: true, min: 1 },
  panelId: { type: String, required: true },
  orderIdsTo: { type: Number, default: 0, min: 0 },
  createdAt: { type: Date, default: Date.now },
});

export const PanelIdentityModel: Model<IPanelIdentity> =
  mongoose.models.PanelIdentity ||
  mongoose.model<IPanelIdentity>("PanelIdentity", PanelIdentitySchema);
