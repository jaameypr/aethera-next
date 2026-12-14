import mongoose, { Schema, type Model } from "mongoose";

/**
 * A route name a project gave up on a host (a rename, a delete, a switch back
 * to its own port, a move), held for that project until `until`: players who
 * still type the old address must not reach another project's server. One
 * per name and host. An expired one counts for nothing (read with `until` in
 * the future); the database removes it after a while (TTL index).
 */
export interface IRouteHold {
  _id: mongoose.Types.ObjectId;
  /** The host's id ("local" for the panel's machine). */
  host: string;
  name: string;
  projectKey: string;
  until: Date;
}

const RouteHoldSchema = new Schema<IRouteHold>({
  host: { type: String, required: true },
  name: { type: String, required: true },
  projectKey: { type: String, required: true },
  until: { type: Date, required: true },
});

RouteHoldSchema.index({ host: 1, name: 1 }, { unique: true });
RouteHoldSchema.index({ projectKey: 1, host: 1 });
RouteHoldSchema.index({ until: 1 }, { expireAfterSeconds: 0 });

export const RouteHoldModel: Model<IRouteHold> =
  mongoose.models.RouteHold || mongoose.model<IRouteHold>("RouteHold", RouteHoldSchema);
