import { followJob, type FollowedJob } from "@/components/backups/follow-job";
import {
  UploadError,
  defaultWaitMs,
  sendInPieces,
  wait,
  type UploadProgress,
} from "@/lib/utils/upload-chunked";

export type UploadPurpose = "file" | "mod" | "plugin" | "datapack" | "world";

export interface ServerUploadOptions {
  onProgress?: (p: UploadProgress) => void;
  /** Hears the job that hands the file to its host, on every poll. */
  onFinishing?: (job: FollowedJob) => void;
  signal?: AbortSignal;
  /** Milliseconds to wait before try number `attempt` (0-based) after a failure. */
  waitMs?: (attempt: number) => number;
}

/** How many times the hand-over is asked for in all. */
const FINISHES = 5;

/** Follows the job, but stops waiting for it as soon as the signal aborts. */
function followUntilCancelled(
  jobId: string,
  onUpdate: ((job: FollowedJob) => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<FollowedJob> {
  const following = followJob(jobId, onUpdate);
  if (!signal) return following;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new UploadError("cancelled"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    following.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Uploads a blob to a server in pieces, then has the panel hand it to its
 * host and follows that job. Resolves with the done job; throws UploadError.
 */
export async function uploadToServer(
  serverId: string,
  file: Blob,
  purpose: UploadPurpose,
  finishBody: Record<string, unknown>,
  options: ServerUploadOptions = {},
): Promise<FollowedJob> {
  const { onProgress, onFinishing, signal } = options;
  const waitMs = options.waitMs ?? defaultWaitMs;
  const uploadId = crypto.randomUUID();
  const base = `/api/servers/${encodeURIComponent(serverId)}/uploads/${uploadId}`;
  let ended = false;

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

    for (let attempt = 0; attempt < FINISHES; attempt++) {
      if (signal?.aborted) throw new UploadError("cancelled");
      const res = await fetch(`${base}/finish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(finishBody),
        signal,
      });
      const body = (await res.json().catch(() => ({}))) as { jobId?: unknown; error?: unknown };
      if (!res.ok || typeof body.jobId !== "string") {
        const message = typeof body.error === "string" ? body.error : `Upload refused (${res.status})`;
        throw new UploadError("refused", message, res.status);
      }

      const job = await followUntilCancelled(body.jobId, onFinishing, signal);
      if (job.status === "done") {
        ended = true;
        return job;
      }
      const message = job.error || "The upload could not be finished";
      if (job.result?.canRetry !== true) throw new UploadError("refused", message);
      if (attempt === FINISHES - 1) throw new UploadError("refused", message);
      await wait(waitMs(attempt), signal);
    }
    throw new UploadError("gaveUp");
  } catch (caught) {
    // A request cut off by the signal says so in its own way.
    const err = signal?.aborted && !(caught instanceof UploadError) ? new UploadError("cancelled") : caught;
    if (err instanceof UploadError && err.kind === "cancelled") {
      // A 409 means the hand-over already runs: nothing to take back then.
      await fetch(base, { method: "DELETE" }).catch(() => {});
    }
    throw err;
  } finally {
    ended = true;
    window.removeEventListener("pagehide", onPageHide);
  }
}
