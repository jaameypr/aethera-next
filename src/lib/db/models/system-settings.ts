import mongoose, { Schema, type Model } from "mongoose";
import { connectDB } from "@/lib/db/connection";

/**
 * Settings of the panel's own machine that are not a server's or a node's:
 * one record, key "system". The players' domain of the machine the panel
 * runs on lives here (a node keeps its own on its record).
 */
export interface ISystemSettings {
  key: "system";
  /** The domain players' hostnames of the panel's machine are under; none: no routing. */
  playersDomain?: string;
  /** The domain was cleared: the router is turned off at the next sync. */
  routingOffPending?: boolean;
}

const SystemSettingsSchema = new Schema<ISystemSettings>({
  key: { type: String, enum: ["system"], required: true, unique: true },
  playersDomain: { type: String, maxlength: 189 },
  routingOffPending: { type: Boolean },
});

export const SystemSettingsModel: Model<ISystemSettings> =
  mongoose.models.SystemSettings || mongoose.model<ISystemSettings>("SystemSettings", SystemSettingsSchema);

export async function getSystemSettings(): Promise<{ playersDomain: string | null; routingOffPending: boolean }> {
  await connectDB();
  const doc = await SystemSettingsModel.findOne({ key: "system" }).lean<ISystemSettings>();
  return { playersDomain: doc?.playersDomain ?? null, routingOffPending: doc?.routingOffPending === true };
}
