import { toast } from "sonner";
import { followInToast, type FollowRetry, type RestoreToastText } from "@/components/backups/follow-job";
import { uploadToServer } from "@/lib/utils/server-upload";
import { TRIES_WITHOUT_PROGRESS, defaultWaitMs, uploadErrorText } from "@/lib/utils/upload-chunked";

/** What the one toast of a world upload says, from the first piece to the restored world. */
export interface WorldUploadText extends RestoreToastText {
  /** Said while the pieces go up. */
  uploading: (percent: number) => string;
  /** Said while the panel converts the zip into the server's world. */
  converting: (percent: number) => string;
  /** Said first when the upload fails; the reason follows. */
  uploadFailed: string;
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
    uploadFailed: t("servers.create.worldUploadFailed"),
    unknown: t("servers.create.unknownError"),
    errorText: (err) => uploadErrorText(err, t, t("servers.create.unknownError")),
  };
}

/**
 * Sends a world zip to a new server in pieces, has the panel turn it into the
 * server's world, and follows the restore job that puts it in place, all in
 * one toast: uploading, converting, restoring, then done or why not. Says
 * whether the world is in place.
 */
export async function uploadWorldInToast(serverId: string, file: File, text: WorldUploadText): Promise<boolean> {
  const id = `world-upload-${serverId}`;
  let restoreJobId: string;
  try {
    const job = await uploadToServer(serverId, file, "world", {}, {
      onProgress: ({ percent }) => toast.message(text.uploading(percent), { id }),
      onFinishing: (job) => {
        if (job.status === "pending" || job.status === "running") {
          toast.message(text.converting(Math.round(job.progress ?? 0)), { id, description: job.message });
        }
      },
    });
    const found = job.result?.restoreJobId;
    if (typeof found !== "string") throw new Error("The panel did not say which restore puts the world in place");
    restoreJobId = found;
  } catch (err) {
    toast.error(`${text.uploadFailed}: ${text.errorText(err)}`, { id });
    return false;
  }
  return followInToast(restoreJobId, text, id, worldFollow);
}
