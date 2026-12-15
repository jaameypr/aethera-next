import { toast } from "sonner";
import {
  followEndTexts,
  followInToast,
  offerAgain,
  type FollowedJob,
  type FollowRetry,
  type RestoreToastText,
  type ToastAction,
} from "@/components/backups/follow-job";
import { discardUpload, finishAgain, uploadToServer, type ServerUploadOptions } from "@/lib/utils/server-upload";
import { TRIES_WITHOUT_PROGRESS, UploadError, defaultWaitMs, uploadErrorText } from "@/lib/utils/upload-chunked";

/** What the one toast of a world upload says, from the first piece to the restored world. */
export interface WorldUploadText extends RestoreToastText {
  /** Said while the pieces go up. */
  uploading: (percent: number) => string;
  /** Said while the panel converts the zip into the server's world. */
  converting: (percent: number) => string;
  /** Said first when the upload fails; the reason follows. */
  uploadFailed: string;
  /** The button on a failed restore that puts the world, which the panel keeps, in place again. */
  tryAgain: string;
  /** The button beside it that has the panel let go of the world it keeps. */
  discard: string;
  /** The panel's refusals and the upload's own failures, in the user's language. */
  errorText: (err: unknown) => string;
}

/** How the restore job is followed: as patiently as the upload itself, since a restore can take minutes. */
export const worldFollow: FollowRetry = { waitMs: defaultWaitMs, giveUpAfter: TRIES_WITHOUT_PROGRESS };

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The texts of a world upload, in the language of `t`. */
export function worldUploadText(t: Translate): WorldUploadText {
  return {
    uploading: (percent) => t("servers.create.worldUploading", { percent }),
    converting: (percent) => t("servers.create.worldConverting", { percent }),
    restoring: (percent) => t("servers.create.worldUploadRestoring", { percent }),
    restored: t("servers.create.worldUploadRestored"),
    failed: t("servers.create.worldUploadRestoreFailed"),
    failedHint: t("servers.create.worldRestoreClearHint"),
    noRoom: t("servers.backups.restoreNoRoom"),
    noRoomCow: t("servers.backups.restoreNoRoomCow"),
    uploadFailed: t("servers.create.worldUploadFailed"),
    tryAgain: t("servers.create.worldTryAgain"),
    discard: t("servers.create.worldDiscard"),
    unknown: t("servers.create.unknownError"),
    followEnded: followEndTexts(t),
    errorText: (err) => uploadErrorText(err, t, t("servers.create.unknownError")),
  };
}

/** The restore job a done world upload says; throws when it says none. */
function restoreJobOf(job: FollowedJob): string {
  const found = job.result?.restoreJobId;
  if (typeof found !== "string") throw new Error("The panel did not say which restore puts the world in place");
  return found;
}

/** How the toast `id` follows the job that converts the zip. */
function converting(text: WorldUploadText, id: string): ServerUploadOptions["onFinishing"] {
  return (job) => {
    if (job.status === "pending" || job.status === "running") {
      toast.message(text.converting(Math.round(job.progress ?? 0)), { id, description: job.message });
    }
  };
}

/** The buttons on a toast of a world the panel keeps: put it in place again, or let it go. */
function keptWorld(serverId: string, uploadId: string, text: WorldUploadText, id: string): [ToastAction, ToastAction] {
  return [
    { label: text.tryAgain, onClick: () => void putInPlaceAgain(serverId, uploadId, text, id) },
    { label: text.discard, onClick: () => void discardUpload(serverId, uploadId) },
  ];
}

/**
 * Follows the restore that puts the world in place. One that fails offers to
 * try again: the panel keeps the upload of a world whose restore failed, and
 * converts and restores it once more without sending it again. Or to let it
 * go, which the panel otherwise does only with its sweep, after a day.
 */
function followWorld(
  serverId: string,
  uploadId: string,
  restoreJobId: string,
  text: WorldUploadText,
  id: string,
): Promise<boolean> {
  const [again, discard] = keptWorld(serverId, uploadId, text, id);
  return followInToast(restoreJobId, text, id, worldFollow, again, discard);
}

/**
 * Has the panel put the world it keeps in place again, in the same toast.
 * Says whether it is in place. When the panel still keeps it after that (the
 * server has a world now, maybe left by the restore that failed: the user
 * clears the folder first), the toast offers it once more.
 */
async function putInPlaceAgain(serverId: string, uploadId: string, text: WorldUploadText, id: string): Promise<boolean> {
  let restoreJobId: string;
  try {
    // The toast that offered it goes on as any: no button, and gone in a while once it has ended.
    toast.message(text.converting(0), { id, duration: undefined, action: undefined, cancel: undefined });
    restoreJobId = restoreJobOf(await finishAgain(serverId, uploadId, {}, { onFinishing: converting(text, id) }));
  } catch (err) {
    const said = `${text.uploadFailed}: ${text.errorText(err)}`;
    if (err instanceof UploadError && err.kept) {
      const hint = err.code === "SERVER_HAS_WORLD" && text.failedHint ? ` ${text.failedHint}` : "";
      toast.error(`${said.replace(/\.+$/, "")}.${hint}`, { id, ...offerAgain(...keptWorld(serverId, uploadId, text, id)) });
    } else {
      toast.error(said, { id });
    }
    return false;
  }
  return followWorld(serverId, uploadId, restoreJobId, text, id);
}

/**
 * Sends a world zip to a new server in pieces, has the panel turn it into the
 * server's world, and follows the restore job that puts it in place, all in
 * one toast: uploading, converting, restoring, then done or why not, with a
 * button to try the restore again. Says whether the world is in place.
 */
export async function uploadWorldInToast(serverId: string, file: File, text: WorldUploadText): Promise<boolean> {
  return sendWorld(serverId, file, text, `world-upload-${serverId}`);
}

/** Sends the world (uploadWorldInToast); with `goOn`, goes on with the upload of it that stopped at a full disk. */
async function sendWorld(serverId: string, file: File, text: WorldUploadText, id: string, goOn?: string): Promise<boolean> {
  let uploadId = "";
  let restoreJobId: string;
  try {
    const job = await uploadToServer(serverId, file, "world", {}, {
      goOn,
      onStarted: (started) => (uploadId = started),
      onProgress: ({ percent }) => toast.message(text.uploading(percent), { id }),
      onFinishing: converting(text, id),
    });
    restoreJobId = restoreJobOf(job);
  } catch (err) {
    const said = `${text.uploadFailed}: ${text.errorText(err)}`;
    // Stopped at a full disk: what arrived is kept, to go on with once there is room.
    const again = {
      label: text.tryAgain,
      onClick: () => {
        // The toast that offered it goes on as any.
        toast.message(text.uploading(0), { id, duration: undefined, action: undefined, cancel: undefined });
        void sendWorld(serverId, file, text, id, uploadId);
      },
    };
    const discard = { label: text.discard, onClick: () => void discardUpload(serverId, uploadId) };
    toast.error(said, { id, ...(err instanceof UploadError && err.kept ? offerAgain(again, discard) : {}) });
    return false;
  }
  return followWorld(serverId, uploadId, restoreJobId, text, id);
}
