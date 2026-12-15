import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// The one-process rule (#71), enforced at the panel's start: a lease in the
// database with a heartbeat. A second panel process on the same database does
// not start; a crashed panel's lease runs out by itself; a restart, where old
// and new overlap for a moment, is not refused for good.

let mongo: MongoMemoryServer;
let lease: typeof import("@/lib/services/panel-lease");
let PanelLeaseModel: typeof import("@/lib/db/models/panel-lease").PanelLeaseModel;

// A time many heartbeats long: a slow machine (a loaded container) that delays a heartbeat by a few hundred ms does not lose the lease.
const FAST = { ttlMs: 2_000, heartbeatMs: 100, waitMs: 300, pollMs: 50 };
const held: { stop(): Promise<void> }[] = [];

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  lease = await import("@/lib/services/panel-lease");
  PanelLeaseModel = (await import("@/lib/db/models/panel-lease")).PanelLeaseModel;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await PanelLeaseModel.deleteMany({});
});

afterEach(async () => {
  while (held.length) await held.pop()!.stop();
  vi.restoreAllMocks();
});

async function take(timing = FAST, onLost = () => {}) {
  const got = await lease.acquirePanelLease(onLost, timing);
  if (got.ok) held.push(got.lease);
  return got;
}

describe("the panel's lease", () => {
  it("is taken by the first process and refused to a second one, which is told who holds it", async () => {
    const first = await take();
    expect(first.ok).toBe(true);
    const second = await take();
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.holder?.pid).toBe(process.pid);
      expect(lease.refusedMessage(second.holder)).toMatch(/Another Aethera panel process already runs on this database/);
    }
  });

  it("is kept by the heartbeat for longer than its time", async () => {
    await take();
    await new Promise((r) => setTimeout(r, FAST.ttlMs + 1_000));
    expect((await take({ ...FAST, waitMs: 0 })).ok).toBe(false);
  });

  it("frees itself when its holder crashed (no heartbeat): a second process gets it after the time", async () => {
    const first = await take();
    expect(first.ok).toBe(true);
    // A crash: the heartbeat stops, nothing is given back.
    if (first.ok) first.lease.abandon();
    const started = Date.now();
    const second = await take({ ...FAST, waitMs: 10_000 });
    expect(second.ok).toBe(true);
    expect(Date.now() - started).toBeGreaterThan(100);
  });

  it("is given back at once by a clean stop, so a restart's new process does not wait for the time", async () => {
    const first = await take();
    if (first.ok) await first.lease.stop();
    const started = Date.now();
    const second = await take({ ...FAST, ttlMs: 60_000, waitMs: 1_000 });
    expect(second.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("is waited for by a process that starts while the old one goes down (a restart, a self-update)", async () => {
    const first = await take({ ...FAST, ttlMs: 60_000 });
    setTimeout(() => void (first.ok && first.lease.stop()), 200);
    const second = await take({ ...FAST, ttlMs: 60_000, waitMs: 2_000 });
    expect(second.ok).toBe(true);
  });

  it("is lost to another process: the one that lost it is told", async () => {
    const lost = vi.fn();
    await take({ ...FAST, ttlMs: 60_000 }, lost);
    // Another process took it over, as when this one could not renew for longer than the time.
    await PanelLeaseModel.updateOne({}, { $set: { holder: "someone-else", expiresAt: new Date(Date.now() + 60_000) } });
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
    expect(lost.mock.calls[0][0]?.host).toBeTruthy();
  });

  it("makes the starting process exit with a clear message when another holds the lease", async () => {
    await take({ ...FAST, ttlMs: 60_000 });
    const exit = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await lease.enforceOneProcess({ exit, timing: { ...FAST, ttlMs: 60_000, waitMs: 200 } });
    expect(exit).toHaveBeenCalledWith(1);
    expect(error.mock.calls.flat().join(" ")).toMatch(/Another Aethera panel process already runs/);
  });

  it("is not taken by anything that does not call it: the backup worker and the scripts leave it alone", async () => {
    const worker = await import("node:fs").then((fs) => fs.readFileSync("scripts/backup-worker.js", "utf-8"));
    expect(worker).not.toMatch(/panel-lease|enforceOneProcess/);
    expect(await PanelLeaseModel.countDocuments()).toBe(0);
  });
});
