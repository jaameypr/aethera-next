import type { NextRequest } from "next/server";
import mongoose from "mongoose";
import { withAuth } from "@/lib/auth/guards";
import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel } from "@/lib/db/models/async-job";
import { canSeeJob } from "@/lib/services/job-access";
import { publicErrorMessage } from "@/lib/api/errors";
import { sseResponse } from "@/lib/api/sse";

export const dynamic = "force-dynamic";

const POLL_INTERVAL_MS = 500;
const TERMINAL_STATUSES = new Set(["done", "error"]);

/**
 * A job's progress, live, until it is done.
 *
 *   event: update   where the job is (at once, and then on every look at it)
 *   event: error    the job is gone, or could not be read; the stream ends
 */
export const GET = withAuth(async (req: NextRequest, { session, params }) => {
  const { jobId } = params;

  // Someone who may not see the job does not learn that it exists.
  await connectDB();
  const seen = async () =>
    mongoose.isValidObjectId(jobId) &&
    canSeeJob(await AsyncJobModel.findById(jobId).select("type payload").lean(), session.userId);
  if (!(await seen())) {
    return Response.json({ error: "Job not found" }, { status: 404 });
  }

  return sseResponse(req.signal, async (channel) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    channel.onClose(() => {
      if (timer) clearTimeout(timer);
    });

    const look = async () => {
      try {
        const job = await AsyncJobModel.findById(jobId).lean();
        if (channel.closed) return;
        if (!job) {
          channel.send("error", { error: "Job not found" });
          channel.close();
          return;
        }

        channel.send("update", {
          status: job.status,
          progress: job.progress,
          message: job.message,
          result: job.result ?? null,
          error: job.error ?? null,
        });
        if (TERMINAL_STATUSES.has(job.status)) {
          channel.close();
          return;
        }
        timer = setTimeout(look, POLL_INTERVAL_MS);
      } catch (err) {
        channel.send("error", { error: publicErrorMessage(err, "Poll error") });
        channel.close();
      }
    };
    await look();
  }, { allowed: seen });
});
