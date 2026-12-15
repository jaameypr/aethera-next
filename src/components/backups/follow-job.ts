import { toast } from "sonner";
import { RESTORE_NO_ROOM_COW_TEXT, RESTORE_NO_ROOM_TEXT } from "@/host/rules/restore-room";
import { renewalFor } from "@/lib/auth/session-renewal";
import { PANEL_ANSWER_HEADER, PANEL_ANSWER_VALUE } from "@/lib/api/panel-answer";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";
import { BACKUP_MOVED, BACKUP_NOT_COMPLETED } from "@/lib/utils/backup-status";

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

/**
 * Why a following ended before its job did: the user was signed out (401),
 * may no longer see the job (403), the job is not there (404), or the asks
 * failed too often, or were refused otherwise.
 */
export type FollowEnd = "signedOut" | "forbidden" | "notFound" | "lost";

/** What each end says, in English; a page says it in its user's words (followEndTexts). Names no kind of job. */
const FOLLOW_END_TEXTS: Record<FollowEnd, string> = {
  signedOut: "You were signed out, so the job could not be followed. Sign in again to see how it went.",
  forbidden: "You may no longer see this job.",
  notFound: "The job is not there any more.",
  lost: "The job's progress could not be followed.",
};

/** The following of a job ended before the job did. `status` is the last answer's, where one came. */
export class FollowError extends Error {
  readonly reason: FollowEnd;
  readonly status?: number;

  constructor(reason: FollowEnd, status?: number) {
    super(FOLLOW_END_TEXTS[reason]);
    this.name = "FollowError";
    this.reason = reason;
    this.status = status;
  }
}

/** The answers that end a following at once, each with its end. */
const ENDS_AT_ONCE: ReadonlyMap<number, FollowEnd> = new Map([
  [401, "signedOut"],
  [403, "forbidden"],
  [404, "notFound"],
]);

/**
 * Whether an answer is waited out, as while the panel restarts: a 5xx, or one
 * that says to come back later (408, 429). Any other refusal ends the
 * following at once: asking again will not change it.
 */
function waitedOut(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Whether an answer is the panel's own error: JSON with a text, and the
 * header the panel puts on every answer of its API. A proxy's page is not,
 * nor is a proxy's JSON `{ "error": ... }` (#134).
 */
async function isPanelError(res: Response): Promise<boolean> {
  if (res.headers.get(PANEL_ANSWER_HEADER) !== PANEL_ANSWER_VALUE) return false;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return false;
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string";
}

/**
 * `work`'s answer, or undefined as soon as `signal` aborts. `work` is not cut
 * off: it goes on, and its answer is not waited for.
 */
function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return work;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(undefined);
      },
    );
  });
}

/**
 * Whether a refusal that would end a following is the panel's verdict, and
 * not one of something on the way (a proxy) or of a session about to be
 * renewed. A 401 is, once the panel refuses to renew the session too
 * (refreshOutcome "rejected"): the renewal the page's fetch wrapper asked for
 * this 401, or else one asked now, shared with any on its way. It is never
 * cut off, as a renewal cut off may cost the session, but an abort of
 * `signal` does not wait for it. A 403 or 404 is when its body is the
 * panel's JSON error: a proxy's page (a firewall's 403) is not. Any other
 * refusal is.
 */
async function panelEnded(res: Response, signal?: AbortSignal): Promise<boolean> {
  if (res.status === 401) return (await unlessAborted(renewalFor(res), signal)) === "rejected";
  if (res.status === 403 || res.status === 404) return isPanelError(res);
  return true;
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** What each end of a following says, in the language of `t`. */
export function followEndTexts(t: Translate): Record<FollowEnd, string> {
  return {
    signedOut: t("jobFollow.signedOut"),
    forbidden: t("jobFollow.forbidden"),
    notFound: t("jobFollow.notFound"),
    lost: t("jobFollow.lost"),
  };
}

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
 * An abort of `signal` ends the following with an AbortError. An ask that
 * gets no answer, one that is waited out (a 5xx), or a refusal that is not
 * the panel's verdict (panelEnded: a 401 while the session may be renewed, a
 * proxy's 403 or 404) fails; without `retry`, more than jobPolling.failuresAllowed
 * failed asks in a row end it. Any other refusal (401, 403, 404) ends it at
 * once. It ends with a FollowError.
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
    if (res && !res.ok && !waitedOut(res.status)) {
      const ended = await panelEnded(res, signal);
      if (signal?.aborted) throw abortError();
      if (ended) throw new FollowError(ENDS_AT_ONCE.get(res.status) ?? "lost", res.status);
    }
    if (!res || !res.ok) {
      failures++;
      if (retry ? failures >= retry.giveUpAfter : failures > jobPolling.failuresAllowed) {
        // With the status of the last answer, where one came: a page may say a proxy's 5xx in its words.
        throw new FollowError("lost", res?.status);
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
  /** Said when a restore is refused because its backup was moved each time it began (the panel says it in English). */
  moved?: string;
  /** Said when the server's disk has not room for what the backup unpacks to (the job says it in English). */
  noRoom?: string;
  /** The same on a disk that copies on write, where deleting what the backup replaces first may make the room. */
  noRoomCow?: string;
  /** Said after the reason when the restore failed. */
  failedHint?: string;
  /** Said as the reason when the following ended before the job did (followEndTexts); its English text otherwise. */
  followEnded?: Record<FollowEnd, string>;
  /** The button on a failed restore that lets go of what it would have tried again (with `again`). */
  discard?: string;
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

/** Why a following ended, in the words `text` has for it, else in English. */
export function followEndText(err: unknown, text: Pick<RestoreToastText, "followEnded">): string {
  if (err instanceof FollowError) return text.followEnded?.[err.reason] ?? err.message;
  return err instanceof Error ? err.message : "";
}

/**
 * Follows a restore job with the toast `id`: how far it is, then that it is
 * restored, or why not. Says whether it is restored. With `retry`, failed asks
 * are waited out as it says. With `again`, a restore job that ended in an
 * error offers it on its toast, which then stays until the user acts or
 * closes it: the button would be gone with it. With `discard` as well, the
 * toast offers to let go of what `again` would try again.
 */
export async function followInToast(
  jobId: string,
  text: RestoreToastText,
  id = `job-${jobId}`,
  retry?: FollowRetry,
  again?: ToastAction,
  discard?: ToastAction,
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
            : ended.error === RESTORE_NO_ROOM_COW_TEXT && text.noRoomCow
              ? text.noRoomCow
              : ended.error;
      toast.error(failedText(text, reason ?? "", true), { id, ...(again ? offerAgain(again, discard) : {}) });
      return false;
    }
    toast.success(text.restored, { id });
    return true;
  } catch (err) {
    toast.error(failedText(text, followEndText(err, text)), { id });
    return false;
  }
}

/**
 * The options of a toast that offers to try again, and, with `discard`, to
 * let go instead: it stays until the user acts or closes it, as its buttons
 * would be gone with it.
 */
export function offerAgain(again: ToastAction, discard?: ToastAction) {
  return {
    duration: Infinity,
    action: {
      label: again.label,
      onClick: (event: { preventDefault(): void }) => {
        // The toast stays: what the button starts goes on in it.
        event.preventDefault();
        again.onClick();
      },
    },
    // The toast goes with this one.
    ...(discard ? { cancel: { label: discard.label, onClick: () => discard.onClick() } } : {}),
  };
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
    const said =
      (reason === BACKUP_NOT_COMPLETED && text.notCompleted) || (reason === BACKUP_MOVED && text.moved) || reason;
    toast.error(failedText(text, said), { id });
    return false;
  }
  return followInToast(jobId, text, id);
}
