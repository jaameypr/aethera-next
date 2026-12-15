import mongoose, { Schema, type Model } from "mongoose";
import { connectDB } from "@/lib/db/connection";

/**
 * Settings of the panel's own machine that are not a server's or a node's:
 * one record, key "system". The players' domain of the machine the panel
 * runs on lives here (a node keeps its own on its record), the limits of
 * hostname routing per project (see routing/route-limits), and the most
 * each user may import (see backup-imports.service).
 */
export interface ISystemSettings {
  key: "system";
  /** The domain players' hostnames of the panel's machine are under; none: no routing. */
  playersDomain?: string;
  /** The domain was cleared: the router is turned off at the next sync. */
  routingOffPending?: boolean;
  /** Route names one project may have on one host; none: the default. 0: no project may route. */
  routeQuota?: number;
  /** Hours a name given up stays held for its project; none: the default. 0: not held. */
  routeHoldHours?: number;
  /** Bytes of backup imports each user may have in all; none: the default. 0: no imports. */
  importLimitBytes?: number;
}

const SystemSettingsSchema = new Schema<ISystemSettings>({
  key: { type: String, enum: ["system"], required: true, unique: true },
  playersDomain: { type: String, maxlength: 189 },
  routingOffPending: { type: Boolean },
  routeQuota: { type: Number, min: 0, validate: { validator: Number.isSafeInteger, message: "A quota is a whole number" } },
  routeHoldHours: { type: Number, min: 0, validate: { validator: Number.isSafeInteger, message: "Hours are a whole number" } },
  importLimitBytes: {
    type: Number,
    min: 0,
    validate: { validator: Number.isSafeInteger, message: "A limit is a whole number of bytes" },
  },
});

export const SystemSettingsModel: Model<ISystemSettings> =
  mongoose.models.SystemSettings || mongoose.model<ISystemSettings>("SystemSettings", SystemSettingsSchema);

export async function getSystemSettings(): Promise<{ playersDomain: string | null; routingOffPending: boolean }> {
  await connectDB();
  const doc = await SystemSettingsModel.findOne({ key: "system" }).lean<ISystemSettings>();
  return { playersDomain: doc?.playersDomain ?? null, routingOffPending: doc?.routingOffPending === true };
}
