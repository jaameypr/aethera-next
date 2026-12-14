import { followJob, type FollowedJob } from "@/components/backups/follow-job";
import {
  TRIES_WITHOUT_PROGRESS,
  UploadError,
  defaultWaitMs,
  limitOf,
  refusal,
  sendInPieces,
  wait,
  type UploadProgress,
} from "@/lib/utils/upload-chunked";

export type UploadPurpose = "file" | "mod" | "plugin" | "datapack" | "world";

export interface ServerUploadOptions {
  /** Told the upload's id before its first piece goes: a finish of it may be asked for again (finishAgain). */
  onStarted?: (uploadId: string) => void;
  onProgress?: (p: UploadProgress) => void;
  /** Hears the job that hands the file to its host, on every poll. */
  onFinishing?: (job: FollowedJob) => void;
  /** Called once the panel has accepted a finish: from here on the upload cannot be taken back. */
  onJobAccepted?: () => void;
  signal?: AbortSignal;
  /**
   * Milliseconds to wait before try number `attempt` (0-based) after a request
   * that got no answer or a 5xx: a piece, a finish, or an ask for its job.
   */
  waitMs?: (attempt: number) => number;
  /** Milliseconds to wait before finish number `attempt + 2` after a hand-over that may pass failed. */
  finishWaitMs?: (attempt: number) => number;
}

/** How many hand-overs are started in all while each ends in an error another finish may mend. */
const FINISHES = 5;

/**
 * The wait before the next finish after a hand-over that may pass failed: 5,
 * 10, 20, 40 s, at most a minute. A node away or a disk without room can
 * take minutes to mend.
 */
export function finishWaitMs(attempt: number): number {
  return Math.min(5000 * 2 ** attempt, 60_000);
}

/** The status of the last answer an error says it gave up after (see followJob), if any. */
function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/** What went wrong, as an UploadError: a request cut off by the signal says so in its own way. */
function asUploadError(caught: unknown, signal?: AbortSignal): UploadError {
  return caught instanceof UploadError
    ? caught
    : signal?.aborted
      ? new UploadError("cancelled")
      : new UploadError("gaveUp", caught instanceof Error ? caught.message : String(caught), statusOf(caught));
}

/** Where a finish stands: whether its job runs, and whether the panel removed the staged file. */
interface FinishState {
  jobRunning: boolean;
  removed: boolean;
}

/**
 * Has the panel hand the upload at `base`, all of it there, to its host and
 * follows that job: finished again while its job ends in an error another
 * finish may mend, FINISHES times in all. Resolves with the done job.
 */
async function finishAndFollow(
  base: string,
  finishBody: Record<string, unknown>,
  options: ServerUploadOptions,
  state: FinishState,
): Promise<FollowedJob> {
  const { onFinishing, onJobAccepted, signal } = options;
  const waitMs = options.waitMs ?? defaultWaitMs;
  const waitToFinish = options.finishWaitMs ?? finishWaitMs;

  /** Asks for the hand-over until the panel answers; says its job. */
  async function startHandOver(): Promise<string> {
    for (let failures = 0; ; ) {
      if (signal?.aborted) throw new UploadError("cancelled");
      const res = await fetch(`${base}/finish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(finishBody),
        signal,
      }).catch(() => null);
      if (signal?.aborted) throw new UploadError("cancelled");
      if (res && res.status < 500) {
        const body = (await res.json().catch(() => ({}))) as {
          jobId?: unknown;
          error?: unknown;
          code?: unknown;
          limit?: unknown;
        };
        if (res.ok && typeof body.jobId === "string") return body.jobId;
        throw refusal(res.status, body);
      }
      failures++;
      if (failures >= TRIES_WITHOUT_PROGRESS) {
        // The status of the last answer goes with it, for the page to say a proxy's 5xx in its words.
        throw new UploadError(
          "gaveUp",
          res ? `Upload not finished (${res.status})` : "The panel could not be reached",
          res?.status,
        );
      }
      await wait(waitMs(failures - 1), signal);
    }
  }

  for (let attempt = 0; ; attempt++) {
    const jobId = await startHandOver();
    state.jobRunning = true;
    onJobAccepted?.();
    const job = await followJob(jobId, onFinishing, signal, { waitMs, giveUpAfter: TRIES_WITHOUT_PROGRESS });
    state.jobRunning = false;
    if (job.status === "done") return job;
    // A job that ended without a text of the panel's is said in the page's own words.
    const message = job.error || "The upload could not be finished";
    const code = typeof job.result?.code === "string" ? job.result.code : undefined;
    const more = { limit: limitOf(job.result?.limit), fromPanel: Boolean(job.error) };
    if (job.result?.canRetry !== true) {
      state.removed = true;
      throw new UploadError("refused", message, undefined, code, more);
    }
    if (attempt === FINISHES - 1) throw new UploadError("refused", message, undefined, code, more);
    await wait(waitToFinish(attempt), signal);
  }
}

/**
 * Uploads a blob to a server in pieces, then has the panel hand it to its
 * host and follows that job. Resolves with the done job; throws UploadError.
 *
 * A request that gets no answer or a 5xx (the panel restarts) is tried again
 * after a wait, as a piece is, up to TRIES_WITHOUT_PROGRESS times in a row. A
 * hand-over that ends in an error another finish may mend (its job says
 * canRetry) is finished again, FINISHES times in all. An upload that fails
 * lets go of its staged file, unless the panel removed it or a hand-over
 * that takes it may still run: its id is not used again. One that is done is
 * the panel's to let go of (a world's, once its restore has ended).
 */
export async function uploadToServer(
  serverId: string,
  file: Blob,
  purpose: UploadPurpose,
  finishBody: Record<string, unknown>,
  options: ServerUploadOptions = {},
): Promise<FollowedJob> {
  const { onProgress, signal } = options;
  const waitMs = options.waitMs ?? defaultWaitMs;
  const uploadId = crypto.randomUUID();
  options.onStarted?.(uploadId);
  const base = uploadBase(serverId, uploadId);
  let ended = false;
  // While a job runs, the hand-over cannot be taken back. A hand-over that
  // failed for good: the panel removed the staged file.
  const state: FinishState = { jobRunning: false, removed: false };

  // The upload's pieces are dropped by the panel when the tab goes away.
  const onPageHide = () => {
    if (!ended) fetch(base, { method: "DELETE", keepalive: true }).catch(() => {});
  };
  window.addEventListener("pagehide", onPageHide);

  try {
    await sendInPieces(
      file,
      { url: base, method: "PUT", uploadId, headers: { "X-Upload-Purpose": purpose } },
      { onProgress, signal, waitMs },
    );
    const job = await finishAndFollow(base, finishBody, options, state);
    ended = true;
    return job;
  } catch (caught) {
    const err = asUploadError(caught, signal);
    // Once a job runs, the file is handed over whatever the user says. A
    // following that gave up does not know: the panel refuses the DELETE
    // while the hand-over runs.
    const handingOver = state.jobRunning && err.kind === "cancelled";
    if (!state.removed && !handingOver) fetch(base, { method: "DELETE", keepalive: true }).catch(() => {});
    throw err;
  } finally {
    ended = true;
    window.removeEventListener("pagehide", onPageHide);
  }
}

/**
 * Has the panel hand over again an upload whose pieces have all arrived and
 * that it keeps (a world whose restore failed), and follows the job as
 * uploadToServer does. Resolves with the done job; throws UploadError. What
 * the panel keeps is left to it: it goes when it is done, or with its sweep.
 */
export async function finishAgain(
  serverId: string,
  uploadId: string,
  finishBody: Record<string, unknown>,
  options: ServerUploadOptions = {},
): Promise<FollowedJob> {
  try {
    return await finishAndFollow(uploadBase(serverId, uploadId), finishBody, options, {
      jobRunning: false,
      removed: false,
    });
  } catch (caught) {
    throw asUploadError(caught, options.signal);
  }
}

function uploadBase(serverId: string, uploadId: string): string {
  return `/api/servers/${encodeURIComponent(serverId)}/uploads/${encodeURIComponent(uploadId)}`;
}
