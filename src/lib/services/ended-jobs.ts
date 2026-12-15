import "server-only";

import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel } from "@/lib/db/models/async-job";

/**
 * A job (AsyncJob) is followed by the page that started it while it runs,
 * and read once as it ends; a backup, an import or an upload keeps what came
 * of it in records of its own. A job that has ended (done or error) is
 * removed once it ended more than ENDED_JOB_KEEP_MS ago: when the panel
 * starts, after its jobs were reset (resetStuckJobs reads the jobs of before
 * first), and once a day. A job that is pending or running is never removed:
 * something still waits for it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a job is kept once it has ended. */
export const ENDED_JOB_KEEP_MS = 7 * DAY_MS;

/** Removes the jobs that ended more than ENDED_JOB_KEEP_MS before `now`. Says how many. */
export async function sweepEndedJobs(now = Date.now()): Promise<number> {
  await connectDB();
  const { deletedCount } = await AsyncJobModel.deleteMany({
    status: { $in: ["done", "error"] },
    updatedAt: { $lt: new Date(now - ENDED_JOB_KEEP_MS) },
  });
  if (deletedCount > 0) console.info(`[jobs] Removed ${deletedCount} job(s) that ended more than a week ago`);
  return deletedCount;
}

function sweep(): void {
  sweepEndedJobs().catch((err) => console.warn("[jobs] Could not remove jobs that ended long ago:", err));
}

/** Sweeps now and once a day after that. Returns a function that stops it. */
export function scheduleEndedJobSweep(): () => void {
  sweep();
  const timer = setInterval(sweep, DAY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
