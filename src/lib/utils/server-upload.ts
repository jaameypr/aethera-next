import { FollowError, followJob, type FollowedJob, type FollowEnd } from "@/components/backups/follow-job";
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
  /**
   * Told the upload's id before its first piece goes: a finish of it may be
   * asked for again (finishAgain), or it is gone on with (`goOn`).
   */
  onStarted?: (uploadId: string) => void;
  /**
   * The id of an upload of this file that stopped at the panel's full disk
   * (UploadError.kept): it goes on from what the panel has of it. One let go
   * of since is sent anew, under an id of its own.
   */
  goOn?: string;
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

/**
 * How far an upload is on its whole way, from 0 to 100: its pieces sent are
 * the first half (`percent` of them while `finishing` is false), putting the
 * file in place the second (`percent` of the job's progress). Full only once
 * the file is there; the bar and the text beside it say the same.
 */
export function uploadPercent(percent: number, finishing: boolean): number {
  return Math.round((finishing ? 50 : 0) + percent / 2);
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

/** The codes of a following that ended at once, for the page to say in its words; one given up after its tries has none. */
const FOLLOW_CODES: Record<FollowEnd, string | undefined> = {
  signedOut: "FOLLOW_SIGNED_OUT",
  forbidden: "FOLLOW_FORBIDDEN",
  notFound: "FOLLOW_NOT_FOUND",
  lost: undefined,
};

/** What went wrong, as an UploadError: a request cut off by the signal says so in its own way. */
function asUploadError(caught: unknown, signal?: AbortSignal): UploadError {
  if (caught instanceof UploadError) return caught;
  if (signal?.aborted) return new UploadError("cancelled");
  const message = caught instanceof Error ? caught.message : String(caught);
  const code = caught instanceof FollowError ? FOLLOW_CODES[caught.reason] : undefined;
  return new UploadError("gaveUp", message, statusOf(caught), code);
}

/** The text of the upload that stops when the page it runs in is left (the page drops it, see uploadToServer). */
const DROPPED_TEXT = "The upload stopped when the page was left";

/**
 * Refusals the panel keeps the upload for (canRetry) that only the user can
 * mend: another finish meanwhile is refused the same way. A world that the
 * server has (what a failed restore of it left) waits until the user clears
 * the folder.
 */
const MENDED_BY_THE_USER: ReadonlySet<string> = new Set(["SERVER_HAS_WORLD"]);

/** Where a finish stands: whether its job runs, and whether the panel removed the staged file. */
interface FinishState {
  jobRunning: boolean;
  removed: boolean;
}

/**
 * Where an upload's pieces go (PUT, and DELETE lets go of it), and where its
 * finish is asked for.
 */
export interface UploadPlace {
  url: string;
  finishUrl: string;
}

/**
 * Has the panel hand the upload that is finished at `finishUrl`, all of it
 * there, to its host and follows that job: finished again while its job ends
 * in an error another finish may mend, FINISHES times in all. One only the
 * user can mend (MENDED_BY_THE_USER) is said at once, the upload kept.
 * Resolves with the done job.
 */
async function finishAndFollow(
  finishUrl: string,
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
      const res = await fetch(finishUrl, {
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
    // The panel keeps the upload, whole, for a finish later: at once when
    // only the user can mend what refused it, else once the finishes ran out.
    if (attempt === FINISHES - 1 || (code !== undefined && MENDED_BY_THE_USER.has(code))) {
      throw new UploadError("refused", message, undefined, code, { ...more, kept: true });
    }
    await wait(waitToFinish(attempt), signal);
  }
}

/**
 * Uploads that stopped at the panel's full disk, which keeps what arrived of
 * them: their place on the panel and how much of them it has, by their id.
 * The user goes on with one (`goOn`) or lets go of it (discardUpload); left
 * with the page, the file is gone, and the panel lets go of it.
 */
const stopped = new Map<string, { base: string; bytes: number }>();

function letGoOfStopped(): void {
  for (const { base } of stopped.values()) fetch(base, { method: "DELETE", keepalive: true }).catch(() => {});
  stopped.clear();
  window.removeEventListener("pagehide", letGoOfStopped);
}

/** Takes an upload off those that stopped: it goes on, or is let go of. Says what the panel has of it. */
function takeStopped(uploadId: string | undefined): { uploadId: string; base: string; bytes: number } | null {
  const found = uploadId === undefined ? undefined : stopped.get(uploadId);
  if (!found) return null;
  stopped.delete(uploadId!);
  if (stopped.size === 0) window.removeEventListener("pagehide", letGoOfStopped);
  return { uploadId: uploadId!, ...found };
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
 * the panel's to let go of (a world's, once its restore has ended). One that
 * stopped at the panel's full disk ends at once, kept as far as it arrived
 * (UploadError.kept): it goes on with `goOn`. One the
 * page dropped as it was left ends as failed (UPLOAD_DROPPED) when the page
 * is shown again from the back/forward cache.
 */
export function uploadToServer(
  serverId: string,
  file: Blob,
  purpose: UploadPurpose,
  finishBody: Record<string, unknown>,
  options: ServerUploadOptions = {},
): Promise<FollowedJob> {
  return uploadTo((uploadId) => placeOf(serverId, uploadId), file, purpose, finishBody, options);
}

/** The same for any place of the panel's that takes uploads as a server's does (a template of a network). */
export async function uploadTo(
  placeFor: (uploadId: string) => UploadPlace,
  file: Blob,
  purpose: string,
  finishBody: Record<string, unknown>,
  options: ServerUploadOptions = {},
): Promise<FollowedJob> {
  const { onProgress, signal } = options;
  const waitMs = options.waitMs ?? defaultWaitMs;
  const goOn = takeStopped(options.goOn);
  const uploadId = goOn?.uploadId ?? crypto.randomUUID();
  options.onStarted?.(uploadId);
  const { url: base, finishUrl } = placeFor(uploadId);
  let ended = false;
  let allSent = false;
  // While a job runs, the hand-over cannot be taken back. A hand-over that
  // failed for good: the panel removed the staged file.
  const state: FinishState = { jobRunning: false, removed: false };

  // The work is cut off by the user's signal, or when the page comes back
  // from the back/forward cache to an upload it dropped as it was left.
  const work = new AbortController();
  const userCancel = () => work.abort();
  if (signal?.aborted) work.abort();
  else signal?.addEventListener("abort", userCancel, { once: true });
  let dropped = false;

  // The upload's pieces are dropped by the panel when the tab goes away; the
  // panel refuses that while a hand-over of it runs.
  let droppedAsLeft = false;
  const onPageHide = () => {
    if (ended) return;
    droppedAsLeft = !state.jobRunning;
    fetch(base, { method: "DELETE", keepalive: true }).catch(() => {});
  };
  // A page shown again from the back/forward cache goes on where it was. An
  // upload the panel dropped as it was left is not there any more: it ends as
  // failed, said as such. One the panel still has (its hand-over had started)
  // goes on.
  const onPageShow = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted || !droppedAsLeft || ended) return;
    droppedAsLeft = false;
    void fetch(base).then(
      (res) => {
        if (res.status !== 404 || ended) return;
        dropped = true;
        work.abort();
      },
      () => {},
    );
  };
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);

  try {
    await sendInPieces(
      file,
      { url: base, method: "PUT", uploadId, headers: { "X-Upload-Purpose": purpose } },
      { onProgress, signal: work.signal, waitMs, from: goOn?.bytes },
    );
    allSent = true;
    const job = await finishAndFollow(finishUrl, finishBody, { ...options, signal: work.signal }, state);
    ended = true;
    return job;
  } catch (caught) {
    if (dropped) throw new UploadError("refused", DROPPED_TEXT, undefined, "UPLOAD_DROPPED", { fromPanel: false });
    const err = asUploadError(caught, work.signal);
    // Once a job runs, the file is handed over whatever the user says. A
    // following that gave up does not know: the panel refuses the DELETE
    // while the hand-over runs.
    const handingOver = state.jobRunning && err.kind === "cancelled";
    if (state.removed || handingOver) throw err;
    if (err.kept && !allSent) {
      stopped.set(uploadId, { base, bytes: err.keptBytes ?? 0 });
      window.addEventListener("pagehide", letGoOfStopped);
      throw err;
    }
    fetch(base, { method: "DELETE", keepalive: true }).catch(() => {});
    // What the panel kept goes with that.
    throw err.kept ? new UploadError(err.kind, err.message, err.status, err.code, { limit: err.limit, fromPanel: err.fromPanel }) : err;
  } finally {
    ended = true;
    signal?.removeEventListener("abort", userCancel);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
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
    return await finishAndFollow(placeOf(serverId, uploadId).finishUrl, finishBody, options, {
      jobRunning: false,
      removed: false,
    });
  } catch (caught) {
    throw asUploadError(caught, options.signal);
  }
}

/**
 * Has the panel let go of an upload it keeps (a world whose restore failed,
 * one that stopped at a full disk), which the user will not try again. What
 * does not get through goes with the panel's sweep.
 */
export function discardUpload(serverId: string, uploadId: string): Promise<void> {
  takeStopped(uploadId);
  return letGoAt(placeOf(serverId, uploadId).url);
}

/** The same for one that stopped at the panel's full disk, wherever it went to. */
export async function discardStopped(uploadId: string): Promise<void> {
  const found = takeStopped(uploadId);
  if (found) await letGoAt(found.base);
}

function letGoAt(url: string): Promise<void> {
  return fetch(url, { method: "DELETE" }).then(
    () => {},
    () => {},
  );
}

/** Where a server's upload goes. */
export function placeOf(serverId: string, uploadId: string): UploadPlace {
  const url = `/api/servers/${encodeURIComponent(serverId)}/uploads/${encodeURIComponent(uploadId)}`;
  return { url, finishUrl: `${url}/finish` };
}
