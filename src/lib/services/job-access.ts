import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import type { AsyncJobType } from "@/lib/db/models/async-job";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { assertServerPermission } from "@/lib/services/server-access";

/** What a user needs on a job's server to see the job, by the job's type. */
const SEEN_WITH: Readonly<Record<AsyncJobType, string>> = {
  "backup:create": "server.backups",
  "backup:restore": "server.backups",
  "backup:import": "server.backups",
  // An upload's job names the file and who uploaded it.
  "upload:finish": "server.files",
};

/**
 * Who may see a job (its status and progress): the user who started it, and
 * a user who may do on the job's server what the job's type asks: work with
 * its backups, or, for an upload, with its files. A job about no server (an
 * import), or of a type not known here, is the starter's alone.
 */
export async function canSeeJob(
  job: { type?: unknown; payload?: unknown } | null,
  userId: string,
): Promise<boolean> {
  if (!job) return false;
  const payload = (job.payload ?? {}) as { actorId?: unknown; serverId?: unknown };
  if (payload.actorId !== undefined && String(payload.actorId) === userId) return true;

  if (typeof job.type !== "string" || !Object.hasOwn(SEEN_WITH, job.type)) return false;
  const permission = SEEN_WITH[job.type as AsyncJobType];
  const serverId = payload.serverId;
  if (typeof serverId !== "string" || !mongoose.isValidObjectId(serverId)) return false;
  await connectDB();
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) return false;
  try {
    await assertServerPermission(server, userId, permission);
    return true;
  } catch {
    return false;
  }
}
