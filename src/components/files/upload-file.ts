import { uploadTo, type UploadPlace } from "@/lib/utils/server-upload";
import { UploadError } from "@/lib/utils/upload-chunked";
import { UploadStoppedError, type FileUploadOptions } from "./file-source";

/**
 * The upload of a source (FileSource.upload) whose place takes uploads in
 * pieces, as a server's does: `path` goes with the finish. A failure is said
 * in the source's words (`textOf`).
 */
export async function uploadFile(
  placeFor: (uploadId: string) => UploadPlace,
  file: File,
  purpose: string,
  path: string,
  { signal, goOn, onProgress, onAccepted, onFinishing }: FileUploadOptions,
  textOf: (err: unknown) => string,
): Promise<void> {
  let uploadId = "";
  try {
    await uploadTo(placeFor, file, purpose, { path }, {
      signal,
      goOn,
      onStarted: (started) => (uploadId = started),
      onProgress: (p) => onProgress(p.percent),
      onJobAccepted: onAccepted,
      onFinishing: (job) => onFinishing(Math.round(job.progress ?? 0)),
    });
  } catch (err) {
    if (err instanceof UploadError && err.kind === "cancelled") throw err;
    const text = textOf(err);
    throw err instanceof UploadError && err.kept ? new UploadStoppedError(text, uploadId) : new Error(text);
  }
}
