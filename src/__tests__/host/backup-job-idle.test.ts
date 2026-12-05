import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
