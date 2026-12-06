import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import mongoose from "mongoose";
import { AsyncJobModel } from "@/lib/db/models/async-job";
import { canSeeJob } from "@/lib/services/job-access";

export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    await connectDB();
    const job = mongoose.isValidObjectId(params.jobId)
      ? await AsyncJobModel.findById(params.jobId).lean()
      : null;
    // Someone who may not see the job does not learn that it exists.
    if (!job || !(await canSeeJob(job, session.userId))) throw notFound("Job not found");

    return Response.json({
      jobId: job._id.toString(),
      type: job.type,
      status: job.status,
      progress: job.progress,
      message: job.message,
      result: job.result ?? null,
      error: job.error ?? null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    });
  } catch (error) {
    return errorResponse(error);
  }
});
