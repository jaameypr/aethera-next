import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { assertServerPermission } from "@/lib/services/server-access";

/**
 * Who may see a backup job (its status and progress): the user who started
 * it, and a user who may work with the backups of the job's server. A job
 * about no server (an import) is the starter's alone.
 */
export async function canSeeJob(
  job: { payload?: unknown } | null,
  userId: string,
): Promise<boolean> {
  if (!job) return false;
  const payload = (job.payload ?? {}) as { actorId?: unknown; serverId?: unknown };
  if (payload.actorId !== undefined && String(payload.actorId) === userId) return true;

  const serverId = payload.serverId;
  if (typeof serverId !== "string" || !mongoose.isValidObjectId(serverId)) return false;
  await connectDB();
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) return false;
  try {
    await assertServerPermission(server, userId, "server.backups");
    return true;
  } catch {
    return false;
  }
}
