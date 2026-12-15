import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Every job is a record (AsyncJob); a hand-over of an upload adds one per
// upload. Once a job has ended (done or error) it is kept a week for the page
// that follows it, then removed. A job that waits or runs is never removed.

const DAY = 24 * 60 * 60 * 1000;

let mongo: MongoMemoryServer;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let jobs: typeof import("@/lib/services/ended-jobs");

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  jobs = await import("@/lib/services/ended-jobs");
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await AsyncJobModel.deleteMany({});
});

/** A job of `status` that changed last `ago` ms before `now`. */
async function jobThat(status: string, ago: number, now: number): Promise<string> {
  const at = new Date(now - ago);
  const { insertedId } = await AsyncJobModel.collection.insertOne({
    type: "upload:finish",
    status,
    progress: 0,
    message: "",
    payload: {},
    createdAt: at,
    updatedAt: at,
  });
  return String(insertedId);
}

describe("the jobs that have ended", () => {
  it("are kept a week", () => {
    expect(jobs.ENDED_JOB_KEEP_MS).toBe(7 * DAY);
  });

  it("are removed once they ended more than a week ago; one that waits or runs never is", async () => {
    const now = Date.now();
    const old = 8 * DAY;
    const young = 6 * DAY;
    const gone = [await jobThat("done", old, now), await jobThat("error", old, now)];
    const kept = [
      await jobThat("done", young, now),
      await jobThat("error", young, now),
      await jobThat("pending", old, now),
      await jobThat("running", old, now),
      await jobThat("running", 400 * DAY, now),
    ];

    expect(await jobs.sweepEndedJobs(now)).toBe(2);

    const left = (await AsyncJobModel.find({}).select("_id").lean()).map((job) => String(job._id));
    expect(left.sort()).toEqual([...kept].sort());
    for (const id of gone) expect(left).not.toContain(id);
  });

  it("are swept at once when the sweep is scheduled", async () => {
    const now = Date.now();
    await jobThat("done", 8 * DAY, now);
    const stop = jobs.scheduleEndedJobSweep();
    try {
      await expect.poll(() => AsyncJobModel.countDocuments(), { timeout: 5000 }).toBe(0);
    } finally {
      stop();
    }
  });
});
