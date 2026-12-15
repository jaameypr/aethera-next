import "server-only";

import { isHostError, JobInputError } from "@/host/errors";
import { uploadMaxBytes } from "@/host/limits";
import { TEMPLATE_UPLOAD_MAX_BYTES } from "@/host/protocol/cloudnet";
import { sizeText } from "@/host/rules/sizes";
import type { TemplateZip } from "@/host/types";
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
import { asTransfer } from "./template-transfers";
import { bytesOf, makeTemplateFolder, writeTemplateBytes } from "./templates-client";
import { assertTemplate, loggedChange, stillAllowed, templateName, templatePathOf, type TemplatePlace } from "./templates.service";

/**
 * Files and zips for a template, uploaded to the panel in pieces as a
 * server's are (server-uploads.service.ts: the same staging, the same limit
 * of open uploads, the same turns), and put in place by a job once they are
 * whole.
 *
 * A zip is unpacked by the panel, not by CloudNet: it is checked whole first
 * (host/local/template-zip.ts), then each of its files is written to the
 * template. A file that is there is replaced, every other one stays.
 */

export type TemplateUploadPurpose = "template-file" | "template-zip";
/** The largest zip that is taken; what it unpacks to has the same limit (template-zip.ts). */
export const TEMPLATE_ZIP_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const PUTTING = "Putting the file in place";
const CHECKING = "Checking the zip";
const UNPACKING = "Writing the files of the zip";
const WAITING = "Waiting for another template transfer on this node";
/** A file of a zip up to this size goes in one piece, held whole. */
const HELD_MAX_BYTES = 4 * 1024 * 1024;
/** Characters of a zip's name in the log. */
const ZIP_NAME_MAX = 255;
/** Paths of a zip's files in the log, and their characters together: one is always named. */
export const ZIP_PATHS_LOGGED = 30;
const ZIP_PATHS_CHARS = 4000;

/** What the log names of a zip's files: the plugins first, as they are code, and then the others in the zip's order. */
export function loggedPaths(files: readonly { path: string }[]): string[] {
  const isPlugin = ({ path }: { path: string }) => /\.jar$/i.test(path);
  const named: string[] = [];
  let chars = 0;
  for (const { path } of [...files.filter(isPlugin), ...files.filter((file) => !isPlugin(file))]) {
    chars += path.length;
    if (named.length === ZIP_PATHS_LOGGED || (named.length > 0 && chars > ZIP_PATHS_CHARS)) break;
    named.push(path);
  }
  return named;
}

export function parseTemplatePurpose(value: unknown): TemplateUploadPurpose {
  if (value === "template-file" || value === "template-zip") return value;
  throw badRequest("Valid X-Upload-Purpose header required");
}

/** What an upload is for, in its record: another template finds nothing under its id. */
const targetOf = ({ access, node, ref }: TemplatePlace) => ({ kind: "template", id: `${access.id}:${node.id}:${templateName(ref)}` });

/** Refused before a piece is read: an id that is none, and a file larger than it may be. */
export function checkTemplatePiece(uploadId: string, purpose: TemplateUploadPurpose, size: number): void {
  checkId(uploadId);
  const max = purpose === "template-zip" ? TEMPLATE_ZIP_UPLOAD_MAX_BYTES : TEMPLATE_UPLOAD_MAX_BYTES;
  if (size > max) throw new HttpError(413, `A file for a template may be at most ${sizeText(max)}`, "TOO_LARGE");
}

export async function acceptTemplatePiece(
  place: TemplatePlace,
  userId: string,
  uploadId: string,
  piece: { offset: number; size: number; purpose: TemplateUploadPurpose; data: Uint8Array },
): Promise<number> {
  const { offset, size, purpose, data } = piece;
  checkTemplatePiece(uploadId, purpose, size);
  const key = keyOf(userId, uploadId);
  return inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    if (offset === 0 && (await wasCancelled("template", userId, uploadId))) throw cancelledUpload();
    return panelStore().pieceUploads.append(
      userId,
      uploadId,
      offset,
      data,
      { target: targetOf(place), purpose, size },
      { max: uploadMaxBytes(), ...openLimits(userId) },
    );
  });
}

/** The user's upload for this template; 404 for any other. */
async function uploadOf(place: TemplatePlace, userId: string, uploadId: string) {
  const upload = await panelStore().pieceUploads.get(userId, uploadId);
  const target = targetOf(place);
  if (!upload || upload.target.kind !== target.kind || upload.target.id !== target.id) throw notFound("No such upload");
  return upload;
}

export async function templateUploadState(place: TemplatePlace, userId: string, uploadId: string): Promise<{ size: number }> {
  checkId(uploadId);
  return { size: (await uploadOf(place, userId, uploadId)).arrived };
}

/** Lets go of an upload, also of one nothing has arrived of yet. Refused while it is put in place. */
export async function cancelTemplateUpload(place: TemplatePlace, userId: string, uploadId: string): Promise<void> {
  checkId(uploadId);
  const key = keyOf(userId, uploadId);
  await inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    const there = await panelStore().pieceUploads.get(userId, uploadId);
    if (there) await uploadOf(place, userId, uploadId);
    await rememberCancel("template", userId, uploadId);
    await panelStore().pieceUploads.remove(userId, uploadId);
    if (!there) throw notFound("No such upload");
  });
}

/**
 * Starts the job that puts an upload that is whole in place, and says it;
 * the same one for a finish while it runs. `path` is where a file goes; a
 * zip goes to the template's top and takes none. `name` is the zip's own, for
 * the log: as the browser says it.
 */
export async function finishTemplateUpload(
  place: TemplatePlace,
  userId: string,
  uploadId: string,
  body: { path?: unknown; name?: unknown },
): Promise<{ jobId: string }> {
  checkId(uploadId);
  const key = keyOf(userId, uploadId);
  return inTurn(key, async () => {
    const upload = await uploadOf(place, userId, uploadId);
    const running = handOvers.get(key);
    if (running) return { jobId: running.jobId };
    if (upload.arrived !== upload.size) throw new HttpError(409, "Not all of the upload has arrived");
    const zip = upload.purpose === "template-zip";
    if (zip && body.path !== undefined) throw badRequest("A zip goes to the top of the template: no path is taken");
    const path = zip ? null : templatePathOf(body.path);
    const name = typeof body.name === "string" ? body.name.slice(0, ZIP_NAME_MAX) : "";

    return panelStore().pieceUploads.admit(userId, uploadId, openLimits(userId), async () => {
      await connectDB();
      const job = await AsyncJobModel.create({
        type: "upload:finish",
        status: "running",
        progress: 0,
        message: zip ? CHECKING : PUTTING,
        // Only who started it sees a job that names no server (job-access.ts).
        payload: { actorId: userId, networkId: place.access.id, uploadId, purpose: upload.purpose },
      });
      const jobId = job._id.toString();
      handOvers.set(key, { serverId: targetOf(place).id, jobId });
      // Not awaited: the browser follows the job.
      void run({ place, userId, uploadId, key, jobId, size: upload.size, path, name }).catch((err) =>
        console.error(`[uploads] Job ${jobId} of a template ended unexpectedly:`, err),
      );
      return { jobId };
    });
  });
}

interface Run {
  place: TemplatePlace;
  userId: string;
  uploadId: string;
  key: string;
  jobId: string;
  size: number;
  /** Where a file goes; null for a zip. */
  path: string | null;
  /** The zip's name; "" for a file. */
  name: string;
}

type Progress = ReturnType<typeof jobProgress>;

/** Whether the same upload can never be put in place: it is let go of then, and else kept for another finish. */
function final(err: unknown): boolean {
  if (err instanceof CutOff) return final(err.cause);
  if (err instanceof JobInputError || isFinal(err)) return true;
  // The template or the right to it is gone, or the request was wrong.
  return err instanceof HttpError && (err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 404);
}

async function run(r: Run): Promise<void> {
  const progress = jobProgress(r.jobId, Math.max(1, r.size));
  let ending: Record<string, unknown>;
  try {
    const result = await putInPlace(r, progress);
    await letGoOf(r);
    ending = { status: "done", progress: 100, message: "Done", result };
  } catch (err) {
    const gone = final(err);
    if (gone) await letGoOf(r);
    else await panelStore().pieceUploads.touch(r.userId, r.uploadId).catch(() => {});
    const { text, code, limit } =
      err instanceof JobInputError ? { text: err.message, code: err.code, limit: err.limit } : publicError(err);
    ending = {
      status: "error",
      message: text,
      error: text,
      result: {
        canRetry: !gone,
        ...(code ? { code } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(err instanceof CutOff ? { written: err.written, of: err.of } : {}),
      },
    };
  } finally {
    // Before the job says it has ended: a finish after that starts anew.
    if (handOvers.get(r.key)?.jobId === r.jobId) handOvers.delete(r.key);
  }
  await progress.settled();
  await AsyncJobModel.updateOne({ _id: r.jobId, status: "running" }, ending).catch((err) =>
    console.error(`[uploads] Could not record the end of job ${r.jobId}:`, err),
  );
}

/** Removes the staged file. A failure is only logged: the sweep removes it later. */
async function letGoOf(r: Run): Promise<void> {
  await panelStore()
    .pieceUploads.remove(r.userId, r.uploadId)
    .catch((err) => console.warn(`[uploads] Could not remove the staged upload of job ${r.jobId}:`, err));
}

async function putInPlace(r: Run, progress: Progress): Promise<Record<string, unknown>> {
  const { place, userId, uploadId, path } = r;
  const { node, ref } = place;
  // The zip is refused before anybody waits for it.
  const zip = path === null ? await panelStore().templateZip(userId, uploadId) : null;
  try {
    return await asTransfer(
      node.id,
      { kind: zip ? "unpack" : "upload", template: templateName(ref) },
      async () => {
        // The upload and the wait may have taken hours: the right and the template are looked at again.
        await assertStillHolding(place.access.id, userId, "network.templates");
        await assertTemplate(place);
        if (zip) return unpack(r, zip, progress);
        const stream = counted(await panelStore().pieceUploads.open(userId, uploadId), progress.sent);
        await loggedChange(place, "NETWORK_TEMPLATE_FILE_WRITTEN", userId, { path, size: r.size }, async () => {
          await writeTemplateBytes(node.id, ref, path!, stream, r.size, { kind: "user-upload", userId });
          return true;
        });
        return { path };
      },
      async () => {
        await AsyncJobModel.updateOne({ _id: r.jobId, status: "running" }, { message: WAITING });
      },
    );
  } finally {
    zip?.close();
  }
}

/** A zip some of whose files were written when it stopped. */
class CutOff extends HttpError {
  constructor(
    cause: unknown,
    readonly written: number,
    readonly of: number,
  ) {
    const { text, code } = publicError(cause);
    super(502, `${written} of ${of} files were written, then: ${text}`, code ?? "ZIP_CUT_OFF");
    this.name = "CutOff";
    this.cause = cause;
  }
}

async function unpack(r: Run, zip: TemplateZip, progress: Progress): Promise<Record<string, unknown>> {
  const { place, userId } = r;
  const { node, ref } = place;
  const files = zip.files.length;
  const details = { zip: r.name, count: files, size: zip.bytes, paths: loggedPaths(zip.files) };
  await loggedChange(place, "NETWORK_TEMPLATE_UNPACKED", userId, details, async () => {
    const allowed = stillAllowed(place, userId);
    let written = 0;
    let bytes = 0;
    try {
      for (const folder of zip.folders) {
        await allowed();
        await makeTemplateFolder(node.id, ref, folder);
      }
      for (const [index, file] of zip.files.entries()) {
        await allowed();
        const data = await fileOf(zip, index);
        await writeTemplateBytes(node.id, ref, file.path, data, file.size, { kind: "user-upload", userId });
        written++;
        bytes += file.size;
        progress.at(Math.min(99, Math.floor(((zip.bytes ? bytes / zip.bytes : 0) + written / files) * 50)), UNPACKING);
      }
    } catch (err) {
      // The node's refusal of one file for good would come again: that is the zip's end.
      if (err instanceof JobInputError || (isHostError(err) && isFinal(err))) throw err;
      throw new CutOff(err, written, files);
    }
    return true;
  });
  return { files };
}

/** A file of the zip, held whole while it is small. One that is not what the zip says of it is the zip's fault. */
async function fileOf(zip: TemplateZip, index: number): Promise<Uint8Array | ReadableStream<Uint8Array>> {
  const stream = await zip.open(index);
  if (zip.files[index].size > HELD_MAX_BYTES) return stream;
  try {
    return new Uint8Array(await bytesOf(stream));
  } catch {
    throw new JobInputError("A file in the zip is not what the zip says of it", "ZIP_SIZE_MISMATCH");
  }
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
