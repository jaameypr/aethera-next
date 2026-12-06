import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { runBackupJob } from "@/host/local/backup-jobs";

// A backup worker that reports no progress for a long time is ended, and its
// job fails: the job does not stay "running", and the server is free again.

let root: string;
let before: string | undefined;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-idle-"));
  before = process.env.AETHERA_WORKER_SCRIPT;
  process.env.AETHERA_WORKER_SCRIPT = path.resolve(__dirname, "fixtures/silent-worker.cjs");
});

afterAll(async () => {
  if (before === undefined) delete process.env.AETHERA_WORKER_SCRIPT;
  else process.env.AETHERA_WORKER_SCRIPT = before;
  await rm(root, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a backup worker that works slowly", () => {
  it("says how far it is while it reads, and is not ended", async () => {
    const dataDir = path.join(root, "slow-run");
    const server = { id: "65f000000000000000000601", projectKey: "proj", identifier: "mc" };
    await mkdir(path.join(dataDir, "proj-mc", "world"), { recursive: true });
    await writeFile(path.join(dataDir, "proj-mc", "world", "slow.dat"), Buffer.alloc(2 * 1024 * 1024, 1));
    const progress: string[] = [];
    const scriptBefore = process.env.AETHERA_WORKER_SCRIPT;
    const optionsBefore = process.env.NODE_OPTIONS;
    process.env.AETHERA_WORKER_SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");
    process.env.NODE_OPTIONS = `--require ${path.resolve(__dirname, "fixtures/slow-read.cjs")}`;

    try {
      // About three seconds of reading; one second without a line would end it.
      const result = await runBackupJob(
        { data: dataDir, backup: path.join(root, "slow-backup") },
        { type: "backup:create", server, filename: "slow.tar.gz", components: ["world"] },
        { onProgress: (p) => progress.push(p.message) },
        "proj-mc",
        { idleMs: 1_000, progressEveryMs: 250 },
      );
      expect(result.type).toBe("backup:create");
      expect(progress.length).toBeGreaterThanOrEqual(6);
    } finally {
      process.env.AETHERA_WORKER_SCRIPT = scriptBefore;
      if (optionsBefore === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = optionsBefore;
    }
  }, 20_000);
});

describe("a backup worker that reports nothing", () => {
  it("is ended after the time without a progress line, and the job fails", async () => {
    const pidFile = path.join(root, "pid");
    process.env.SILENT_WORKER_PID_FILE = pidFile;
    const progress: number[] = [];

    try {
      await expect(
        runBackupJob(
          { data: path.join(root, "run"), backup: path.join(root, "backup") },
          { type: "backup:import", staged: "imports/x.tmp", filename: "x.tar.gz" },
          { onProgress: (p) => progress.push(p.percent) },
          undefined,
          { idleMs: 1_000 },
        ),
      ).rejects.toThrow(/reported nothing for .* and was ended/);
    } finally {
      delete process.env.SILENT_WORKER_PID_FILE;
    }

    expect(progress).toEqual([5]);
    const pid = Number(await readFile(pidFile, "utf-8"));
    // On Windows the shell in between is ended, not the worker (development only).
    if (process.platform !== "win32") expect(alive(pid)).toBe(false);
  }, 15_000);
});
