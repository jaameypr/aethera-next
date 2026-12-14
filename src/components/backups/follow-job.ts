import { toast } from "sonner";
import { RESTORE_NO_ROOM_TEXT } from "@/host/rules/restore-room";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";
import { BACKUP_NOT_COMPLETED } from "@/lib/utils/backup-status";

/**
 * A restore is a job: the panel answers when it is queued, and the job says
 * how far it is and how it ended (GET /api/jobs/<id>). The pages follow it
 * until it has ended before they say what came of it.
 */

export interface FollowedJob {
  status: "pending" | "running" | "done" | "error";
  progress?: number;
  message?: string;
  error?: string | null;
  result?: Record<string, unknown> | null;
}

/** How often a job is asked, and how many failed asks in a row end the following. */
export const jobPolling = { everyMs: 1000, failuresAllowed: 5 };

function abortError(): Error {
  const err = new Error("The following was stopped");
  err.name = "AbortError";
  return err;
}

/** Sleeps `ms`; rejects at once when the signal aborts. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** How a following waits out asks that fail, as while the panel restarts. */
export interface FollowRetry {
  /** The wait after failed ask number `n` in a row (0-based), in place of the usual one. */
  waitMs: (n: number) => number;
  /** How many failed asks in a row end the following. */
  giveUpAfter: number;
}

/**
 * Asks the job until it has ended; `onUpdate` hears every state. Resolves with its last one.
 * An abort of `signal` ends the following with an AbortError. Without `retry`,
 * more than jobPolling.failuresAllowed failed asks in a row end it.
 */
export async function followJob(
  jobId: string,
  onUpdate?: (job: FollowedJob) => void,
  signal?: AbortSignal,
  retry?: FollowRetry,
): Promise<FollowedJob> {
  let failures = 0;
  for (;;) {
    await sleep(retry && failures > 0 ? retry.waitMs(failures - 1) : jobPolling.everyMs, signal);
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { signal }).catch(() => null);
    if (signal?.aborted) throw abortError();
    if (!res || !res.ok) {
      failures++;
      if (retry ? failures >= retry.giveUpAfter : failures > jobPolling.failuresAllowed) {
        // With the status of the last answer, where one came: a page may say a proxy's 5xx in its words.
        throw Object.assign(new Error("The restore's progress could not be followed"), res ? { status: res.status } : {});
      }
      continue;
    }
    failures = 0;
    const job = (await res.json()) as FollowedJob;
    onUpdate?.(job);
    if (job.status === "done" || job.status === "error") return job;
  }
}

/**
 * Restores `components` of a backup into a server and follows the job until
 * it has ended. Throws with the panel's reason when the restore is refused
 * (an empty message when it gave none).
 */
export async function restoreAndFollow(
  backupId: string,
  serverId: string,
  components: string[],
  onUpdate?: (job: FollowedJob) => void,
): Promise<FollowedJob> {
  const res = await fetch(`/api/backups/${backupId}/restore-to/${serverId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ components }),
  });
  const data = (await res.json().catch(() => ({}))) as { jobId?: unknown; error?: unknown };
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "");
  // An answer without a job was restored at once.
  if (typeof data.jobId !== "string") return { status: "done" };
  return followJob(data.jobId, onUpdate);
}

/** What the toast of a followed restore says. */
export interface RestoreToastText {
  restoring: (percent: number) => string;
  restored: string;
  failed: string;
  unknown: string;
  /** Said for a backup archive that is not the one that was made (the job says it in English). */
  archiveChanged?: string;
  /** Said when the restore of a backup that was not completed is refused (the panel says it in English). */
  notCompleted?: string;
  /** Said when the server's disk has not room for what the backup unpacks to (the job says it in English). */
  noRoom?: string;
  /** Said after the reason when the restore failed. */
  failedHint?: string;
}

/**
 * The text of a failed restore: what failed, why, and, only when the restore
 * job itself ended in an error, the hint.
 */
function failedText(text: RestoreToastText, reason: string, jobFailed = false): string {
  if (!jobFailed || !text.failedHint) return `${text.failed}: ${reason || text.unknown}`;
  return `${text.failed}: ${(reason || text.unknown).replace(/\.+$/, "")}. ${text.failedHint}`;
}

/** A button on a toast: what it says, and what it does. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

/**
 * Follows a restore job with the toast `id`: how far it is, then that it is
 * restored, or why not. Says whether it is restored. With `retry`, failed asks
 * are waited out as it says. With `again`, a restore job that ended in an
 * error offers it on its toast, which then stays until the user acts or
 * closes it: the button would be gone with it.
 */
export async function followInToast(
  jobId: string,
  text: RestoreToastText,
  id = `job-${jobId}`,
  retry?: FollowRetry,
  again?: ToastAction,
): Promise<boolean> {
  try {
    const ended = await followJob(
      jobId,
      (job) => {
        if (job.status === "pending" || job.status === "running") {
          toast.message(text.restoring(Math.round(job.progress ?? 0)), { id, description: job.message });
        }
      },
      undefined,
      retry,
    );
    if (ended.status === "error") {
      const reason =
        ended.error === ARCHIVE_CHANGED && text.archiveChanged
          ? text.archiveChanged
          : ended.error === RESTORE_NO_ROOM_TEXT && text.noRoom
            ? text.noRoom
            : ended.error;
      toast.error(failedText(text, reason ?? "", true), {
        id,
        ...(again
          ? {
              duration: Infinity,
              action: {
                label: again.label,
                onClick: (event: { preventDefault(): void }) => {
                  // The toast stays: what the button starts goes on in it.
                  event.preventDefault();
                  again.onClick();
                },
              },
            }
          : {}),
      });
      return false;
    }
    toast.success(text.restored, { id });
    return true;
  } catch (err) {
    toast.error(failedText(text, err instanceof Error ? err.message : ""), { id });
    return false;
  }
}

/**
 * Restores into a server with one toast that follows the job: how far it is,
 * then that it is restored, or why not. Says whether it is restored.
 */
export async function restoreInToast(
  backupId: string,
  serverId: string,
  components: string[],
  text: RestoreToastText,
): Promise<boolean> {
  const id = `restore-${backupId}-${serverId}`;
  let jobId: string | undefined;
  try {
    const res = await fetch(`/api/backups/${backupId}/restore-to/${serverId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ components }),
    });
    const data = (await res.json().catch(() => ({}))) as { jobId?: unknown; error?: unknown };
    if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "");
    // An answer without a job was restored at once.
    if (typeof data.jobId !== "string") {
      toast.success(text.restored, { id });
      return true;
    }
    jobId = data.jobId;
  } catch (err) {
    const reason = err instanceof Error ? err.message : "";
    const said = reason === BACKUP_NOT_COMPLETED && text.notCompleted ? text.notCompleted : reason;
    toast.error(failedText(text, said), { id });
    return false;
  }
  return followInToast(jobId, text, id);
}
