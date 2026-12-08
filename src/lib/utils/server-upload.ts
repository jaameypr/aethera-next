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
  /** Called once the panel has accepted the finish: from here on the upload cannot be taken back. */
  onJobAccepted?: () => void;
  signal?: AbortSignal;
  /** Milliseconds to wait before try number `attempt` (0-based) after a failure. */
  waitMs?: (attempt: number) => number;
}

/** How many times the hand-over is asked for in all. */
const FINISHES = 5;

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
  const { onProgress, onFinishing, onJobAccepted, signal } = options;
  const waitMs = options.waitMs ?? defaultWaitMs;
  const uploadId = crypto.randomUUID();
  const base = `/api/servers/${encodeURIComponent(serverId)}/uploads/${uploadId}`;
  let ended = false;
  // While a job runs, the hand-over cannot be taken back.
  let jobRunning = false;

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
      let failure: UploadError | null = null;
      try {
        const res = await fetch(`${base}/finish`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(finishBody),
          signal,
        });
        const body = (await res.json().catch(() => ({}))) as { jobId?: unknown; error?: unknown };
        if (res.status >= 500) {
          failure = new UploadError("gaveUp", `Upload not finished (${res.status})`, res.status);
        } else if (!res.ok || typeof body.jobId !== "string") {
          const message = typeof body.error === "string" ? body.error : `Upload refused (${res.status})`;
          throw new UploadError("refused", message, res.status);
        } else {
          jobRunning = true;
          onJobAccepted?.();
          const job = await followJob(body.jobId, onFinishing, signal);
          if (job.status === "done") {
            ended = true;
            return job;
          }
          jobRunning = false;
          const message = job.error || "The upload could not be finished";
          if (job.result?.canRetry !== true) throw new UploadError("refused", message);
          failure = new UploadError("refused", message);
        }
      } catch (err) {
        // A request that did not get through is tried again; anything else ends it.
        if (err instanceof UploadError || signal?.aborted) throw err;
        if (jobRunning) throw err;
        failure = new UploadError("gaveUp", err instanceof Error ? err.message : String(err));
      }
      if (attempt === FINISHES - 1) throw failure;
      await wait(waitMs(attempt), signal);
    }
    throw new UploadError("gaveUp");
  } catch (caught) {
    // A request cut off by the signal says so in its own way.
    const err =
      caught instanceof UploadError
        ? caught
        : signal?.aborted
          ? new UploadError("cancelled")
          : new UploadError("gaveUp", caught instanceof Error ? caught.message : String(caught));
    if (err instanceof UploadError && err.kind === "cancelled" && !jobRunning) {
      // Once a job runs, the file is handed over whatever the user says.
      await fetch(base, { method: "DELETE" }).catch(() => {});
    }
    throw err;
  } finally {
    ended = true;
    window.removeEventListener("pagehide", onPageHide);
  }
}
