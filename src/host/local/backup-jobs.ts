import { exec, execFile } from "node:child_process";
import type { BackupJob, BackupJobResult, BackupProgress } from "../types";
import { withoutHostPaths } from "../paths";
import { HostError, JobInputError } from "../errors";

/**
 * Backup jobs in a process of their own, so that packing or unpacking a
 * world does not hold up the process that asked for it.
 *
 * The worker is scripts/backup-worker.js. It is handed the job and the two
 * directories on its standard input and answers on its standard output, one
 * JSON document per line (see the head of that file). It knows no database:
 * what came of a job is handed back to the caller, who writes it down.
 *
 * Set AETHERA_WORKER_SCRIPT to the absolute path of scripts/backup-worker.js.
 * Docker: set in docker-entrypoint.sh.
 * Dev: add AETHERA_WORKER_SCRIPT=<project_root>/scripts/backup-worker.js to .env.local
 */

/**
 * A worker that says nothing about its progress for this long is ended, and
 * its job fails: a job must not stay "running" (and its server busy) forever.
 */
export const WORKER_IDLE_LIMIT_MS = 30 * 60 * 1000;

/** How often a worker that is reading says how far it is (at most). */
export const WORKER_PROGRESS_EVERY_MS = 30 * 1000;

/** A worker that packs a million files says so five thousand times. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

function resolveWorkerScript(): string {
  const script = process.env.AETHERA_WORKER_SCRIPT;
  if (!script) {
    throw new Error(
      "[backup-runner] AETHERA_WORKER_SCRIPT env var is not set. " +
        "Set it to the absolute path of scripts/backup-worker.js.",
    );
  }
  // The path is put into a shell command below. It comes from this process's
  // own environment, never from a request; even so, nothing a shell would act
  // on is let through.
  if (/["'`$\r\n]/.test(script)) {
    throw new Error("[backup-runner] AETHERA_WORKER_SCRIPT must be a plain path");
  }
  return script;
}

interface WorkerLine {
  t?: unknown;
  percent?: unknown;
  message?: unknown;
  result?: unknown;
  input?: unknown;
  code?: unknown;
  limit?: unknown;
}

/** A code the worker gives a failure: capitals and underscores. */
const FAILURE_CODE = /^[A-Z][A-Z_]{0,39}$/;

/** A limit the worker names with a failure: a whole number of bytes. */
function limitOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function runBackupJob(
  dirs: { data: string; backup: string; upload?: string },
  job: BackupJob,
  sink?: { onProgress(progress: BackupProgress): void },
  /** The server's folder in the data directory, as the host resolved it. */
  folder?: string,
  options: { idleMs?: number; progressEveryMs?: number } = {},
): Promise<BackupJobResult> {
  return new Promise<BackupJobResult>((resolve, reject) => {
    const script = resolveWorkerScript();

    let result: BackupJobResult | undefined;
    let failure: string | undefined;
    /** Whether the job failed for what it was given (see JobInputError), and the failure's code and limit. */
    let inputFailed = false;
    let failureCode: string | undefined;
    let failureLimit: number | undefined;
    let pending = "";

    const idleMs = options.idleMs ?? WORKER_IDLE_LIMIT_MS;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let endedForSilence = false;
    const watch = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        endedForSilence = true;
        if (process.platform === "win32" && child?.pid) {
          // There the shell stays in between: end it with the worker under it.
          execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {});
        } else {
          child?.kill("SIGKILL");
        }
      }, idleMs);
      idleTimer.unref?.();
    };

    const onLine = (text: string) => {
      if (!text.trim()) return;
      let line: WorkerLine;
      try {
        line = JSON.parse(text) as WorkerLine;
      } catch {
        return; // not one of the worker's lines
      }
      if (!line || typeof line !== "object") return;

      if (line.t === "progress") {
        if (typeof line.percent !== "number" || typeof line.message !== "string") return;
        watch();
        try {
          sink?.onProgress({ percent: line.percent, message: line.message });
        } catch {
          // the caller's trouble is not the job's
        }
      } else if (line.t === "result") {
        const value = line.result as { type?: unknown } | null;
        if (value && typeof value === "object" && value.type === job.type) {
          result = value as BackupJobResult;
        }
      } else if (line.t === "error") {
        failure = typeof line.message === "string" ? line.message : "The backup worker failed";
        inputFailed = line.input === true;
        failureCode = typeof line.code === "string" && FAILURE_CODE.test(line.code) ? line.code : undefined;
        failureLimit = limitOf(line.limit);
      }
    };

    // exec() takes a plain shell command string; Turbopack does NOT analyze
    // shell strings as module paths (unlike fork/spawn which are special-cased).
    // On Linux the shell gives way to node ("exec"), so ending the child ends
    // the worker itself.
    const command = process.platform === "win32" ? `node "${script}"` : `exec node "${script}"`;
    const child = exec(
      command,
      { env: { ...process.env }, maxBuffer: MAX_OUTPUT_BYTES },
      (err, _stdout, stderr) => {
        clearTimeout(idleTimer);
        onLine(pending);
        pending = "";
        // What the worker said besides its lines (how full a disk is, a warning) is for the log only.
        const said = String(stderr ?? "").trim();
        if (said && (failure !== undefined || err)) console.warn("[backup-runner] The backup worker said:", said.slice(-4000));

        if (endedForSilence) {
          const span =
            idleMs >= 60_000
              ? `${Math.round(idleMs / 60_000)} minutes`
              : `${Math.round(idleMs / 1000)} seconds`;
          return reject(new Error(`The backup worker reported nothing for ${span} and was ended`));
        }

        // What a job fails with is stored, shown and sent on: no path of the
        // host goes with it. The whole of it goes to the log.
        if (failure !== undefined) {
          const message = withoutHostPaths(failure);
          if (inputFailed) return reject(new JobInputError(message, failureCode, failureLimit));
          // A refusal of the host's that another run may mend, with what it is (NO_DISK_ROOM).
          if (failureCode) return reject(new HostError("REFUSED", message, { reason: failureCode }));
          return reject(new Error(message));
        }
        if (err) {
          console.error("[backup-runner] The backup worker could not be run:", err.message);
          return reject(new Error("The backup worker could not be run"));
        }
        if (!result) return reject(new Error("The backup worker ended without a result"));
        resolve(result);
      },
    );

    child?.stdout?.on("data", (chunk: string | Buffer) => {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    });

    // A worker that ended before it read its job: its exit says what happened.
    child?.stdin?.on("error", () => {});
    child?.stdin?.end(
      JSON.stringify({
        dirs,
        job,
        ...(folder !== undefined ? { folder } : {}),
        // The worker says how far it is at least this often while it reads,
        // well within the time after which it is ended for silence.
        progressEveryMs: options.progressEveryMs ?? WORKER_PROGRESS_EVERY_MS,
      }),
    );
    watch();
  });
}
