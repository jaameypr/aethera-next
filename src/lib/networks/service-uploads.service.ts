import "server-only";

import { uploadMaxBytes } from "@/host/limits";
import { sizeText } from "@/host/rules/sizes";
import { badRequest, HttpError, notFound, publicError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel } from "@/lib/db/models/async-job";
import { panelStore } from "@/lib/hosts";
import {
  beingFinished,
  checkId,
  handOvers,
  inTurn,
  isFinal,
  jobProgress,
  keyOf,
  openLimits,
} from "@/lib/services/server-uploads.service";
import { cancelledUpload, rememberCancel, wasCancelled } from "@/lib/services/upload-tombstones";
import { assertStillHolding } from "./network-access";
import { servicePathOf, servicePlace, type ServicePlace } from "./service-disk";
import { putServiceFile } from "./service-files.service";

/**
 * Files for a static service, uploaded to the panel in pieces as a server's
 * are (server-uploads.service.ts: the same staging, the same limit of open
 * uploads, the same turns), and handed to the node by a job once they are
 * whole. The node puts a file in place whole or not at all.
 */

const PURPOSE = "service-file";
const PUTTING = "Putting the file in place";

export function parseServicePurpose(value: unknown): void {
  if (value !== PURPOSE) throw badRequest("Valid X-Upload-Purpose header required");
}

/** What an upload is for, in its record: another service finds nothing under its id. */
const targetOf = ({ access, service }: ServicePlace) => ({ kind: "service", id: `${access.id}:${service.name}` });

/** Refused before a piece is read: an id that is none, and a file larger than it may be. */
export function checkServicePiece(uploadId: string, size: number): void {
  checkId(uploadId);
  const max = uploadMaxBytes();
  if (size > max) throw new HttpError(413, `A file may be at most ${sizeText(max)}`, "TOO_LARGE");
}

export async function acceptServicePiece(
  place: ServicePlace,
  userId: string,
  uploadId: string,
  piece: { offset: number; size: number; data: Uint8Array },
): Promise<number> {
  const { offset, size, data } = piece;
  checkServicePiece(uploadId, size);
  const key = keyOf(userId, uploadId);
  return inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    if (offset === 0 && (await wasCancelled("service", userId, uploadId))) throw cancelledUpload();
    return panelStore().pieceUploads.append(
      userId,
      uploadId,
      offset,
      data,
      { target: targetOf(place), purpose: PURPOSE, size },
      { max: uploadMaxBytes(), ...openLimits(userId) },
    );
  });
}

/** The user's upload for this service; 404 for any other. */
async function uploadOf(place: ServicePlace, userId: string, uploadId: string) {
  const upload = await panelStore().pieceUploads.get(userId, uploadId);
  const target = targetOf(place);
  if (!upload || upload.target.kind !== target.kind || upload.target.id !== target.id) throw notFound("No such upload");
  return upload;
}

export async function serviceUploadState(place: ServicePlace, userId: string, uploadId: string): Promise<{ size: number }> {
  checkId(uploadId);
  return { size: (await uploadOf(place, userId, uploadId)).arrived };
}

/** Lets go of an upload, also of one nothing has arrived of yet. Refused while it is put in place. */
export async function cancelServiceUpload(place: ServicePlace, userId: string, uploadId: string): Promise<void> {
  checkId(uploadId);
  const key = keyOf(userId, uploadId);
  await inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    const there = await panelStore().pieceUploads.get(userId, uploadId);
    if (there) await uploadOf(place, userId, uploadId);
    await rememberCancel("service", userId, uploadId);
    await panelStore().pieceUploads.remove(userId, uploadId);
    if (!there) throw notFound("No such upload");
  });
}

/** Starts the job that puts an upload that is whole in place, and says it; the same one for a finish while it runs. */
export async function finishServiceUpload(
  place: ServicePlace,
  userId: string,
  uploadId: string,
  body: { path?: unknown },
): Promise<{ jobId: string }> {
  checkId(uploadId);
  const path = servicePathOf(body.path);
  const key = keyOf(userId, uploadId);
  return inTurn(key, async () => {
    const upload = await uploadOf(place, userId, uploadId);
    const running = handOvers.get(key);
    if (running) return { jobId: running.jobId };
    if (upload.arrived !== upload.size) throw new HttpError(409, "Not all of the upload has arrived");
    return panelStore().pieceUploads.admit(userId, uploadId, openLimits(userId), async () => {
      await connectDB();
      const job = await AsyncJobModel.create({
        type: "upload:finish",
        status: "running",
        progress: 0,
        message: PUTTING,
        // Only who started it sees a job that names no server (job-access.ts).
        payload: { actorId: userId, networkId: place.access.id, uploadId, purpose: PURPOSE },
      });
      const jobId = job._id.toString();
      handOvers.set(key, { serverId: targetOf(place).id, jobId });
      // Not awaited: the browser follows the job.
      void handOver({ place, userId, uploadId, key, jobId, size: upload.size, path }).catch((err) =>
        console.error(`[uploads] Job ${jobId} of a service ended unexpectedly:`, err),
      );
      return { jobId };
    });
  });
}

interface HandOver {
  place: ServicePlace;
  userId: string;
  uploadId: string;
  key: string;
  jobId: string;
  size: number;
  path: string;
}

/** Refusals of the node that the same upload would get again. */
const FINAL = new Set(["LINK_REFUSED", "FILE_EXISTS", "NOT_FOUND"]);

/** Whether the same upload can never be put in place: it is let go of then, and else kept for another finish. */
function final(err: unknown): boolean {
  if (isFinal(err) || FINAL.has((err as { code?: string }).code ?? "")) return true;
  // The service or the right to it is gone, or the request was wrong.
  return err instanceof HttpError && (err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 404);
}

async function handOver(h: HandOver): Promise<void> {
  const progress = jobProgress(h.jobId, Math.max(1, h.size));
  let ending: Record<string, unknown>;
  try {
    // The upload may have taken hours: the right and the service are looked at again.
    const access = await assertStillHolding(h.place.access.id, h.userId, "network.files");
    const place = await servicePlace(access, h.place.service.name);
    const stream = counted(await panelStore().pieceUploads.open(h.userId, h.uploadId), progress.sent);
    await putServiceFile(place, h.userId, h.path, stream, h.size);
    await letGoOf(h);
    ending = { status: "done", progress: 100, message: "Done", result: { path: h.path } };
  } catch (err) {
    const gone = final(err);
    if (gone) await letGoOf(h);
    else await panelStore().pieceUploads.touch(h.userId, h.uploadId).catch(() => {});
    const { text, code, limit } = publicError(err);
    ending = {
      status: "error",
      message: text,
      error: text,
      result: { canRetry: !gone, ...(code ? { code } : {}), ...(limit !== undefined ? { limit } : {}) },
    };
  } finally {
    // Before the job says it has ended: a finish after that starts anew.
    if (handOvers.get(h.key)?.jobId === h.jobId) handOvers.delete(h.key);
  }
  await progress.settled();
  await AsyncJobModel.updateOne({ _id: h.jobId, status: "running" }, ending).catch((err) =>
    console.error(`[uploads] Could not record the end of job ${h.jobId}:`, err),
  );
}

/** Removes the staged file. A failure is only logged: the sweep removes it later. */
async function letGoOf(h: HandOver): Promise<void> {
  await panelStore()
    .pieceUploads.remove(h.userId, h.uploadId)
    .catch((err) => console.warn(`[uploads] Could not remove the staged upload of job ${h.jobId}:`, err));
}

/** `source`, telling how much of it was taken. */
function counted(source: ReadableStream<Uint8Array>, sent: (bytes: number) => void): ReadableStream<Uint8Array> {
  let bytes = 0;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        sent(bytes);
        controller.enqueue(chunk);
      },
    }),
  );
}
