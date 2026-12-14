import "server-only";

import { uploadMaxBytes } from "@/host/limits";
import type { OpenUploadLimits } from "@/host/types";
import { badRequest, HttpError } from "@/lib/api/errors";
import { panelStore } from "@/lib/hosts";
import { OPEN_UPLOADS_PER_USER, UPLOAD_IDLE_MS } from "@/lib/services/server-uploads.service";

/**
 * Modpack files (.mrpack) uploaded in pieces for a new server.
 *
 * They arrive in the panel's store (PanelStore.packUploads) as any upload in
 * pieces does: a user has at most OPEN_UPLOADS_PER_USER of them open, the
 * first piece declares the size and the disk must have room for it, and no
 * piece takes the file past that size. Once whole, the upload is read for
 * its index and kept for the server (PanelStore.packs).
 */

const PACK_TARGET = { kind: "pack", id: "mrpack" } as const;
const PACK_PURPOSE = "mrpack";
const UPLOAD_ID = /^[a-f0-9-]{36}$/;

// On globalThis, so that the routes share it where each has its own copy of this module.
const shared = globalThis as typeof globalThis & { __aetheraPackUploadTurns?: Map<string, Promise<void>> };
/** One upload's pieces and finish, one after the other. */
const turns = (shared.__aetheraPackUploadTurns ??= new Map());

/** Calls with the same key run one after the other; the entry is gone when none is left. */
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (turns.get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(
    () => {},
    () => {},
  );
  turns.set(key, tail);
  void tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  return run;
}

/** Turns taken or waited for (for tests: 0 when idle). */
export function openPackTurns(): number {
  return turns.size;
}

function checkId(uploadId: unknown): asserts uploadId is string {
  if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) throw badRequest("Valid uploadId required");
}

function limits(): OpenUploadLimits {
  return { maxOpen: OPEN_UPLOADS_PER_USER, idleMs: UPLOAD_IDLE_MS, alsoOpen: () => [] };
}

/**
 * One piece of the user's modpack upload; says the size the upload has after
 * it. The first piece (offset 0) declares the size: refused when the user has
 * as many uploads open as they may (TooManyUploadsError), or when the disk has
 * not room for it. Later pieces are held to that size.
 */
export function acceptPackPiece(
  owner: string,
  uploadId: string,
  offset: number,
  size: number,
  data: Uint8Array,
): Promise<number> {
  checkId(uploadId);
  return inTurn(`${owner}:${uploadId}`, () =>
    panelStore().packUploads.append(
      owner,
      uploadId,
      offset,
      data,
      { target: PACK_TARGET, purpose: PACK_PURPOSE, size },
      { max: uploadMaxBytes(), ...limits() },
    ),
  );
}

/**
 * Reads the index of the user's modpack upload once all of it has arrived,
 * and keeps the file for the server it is for. Says the index's text, or null
 * when there is no such upload. A file that is no modpack is removed (its
 * place among the user's open uploads is free again) and refused.
 */
export function finishPackUpload(owner: string, uploadId: unknown): Promise<string | null> {
  checkId(uploadId);
  return inTurn(`${owner}:${uploadId}`, async () => {
    const store = panelStore().packUploads;
    const upload = await store.get(owner, uploadId);
    if (!upload || upload.target.kind !== PACK_TARGET.kind) return null;
    if (upload.arrived !== upload.size) throw new HttpError(409, "Not all of the upload has arrived");

    return store.admit(owner, uploadId, limits(), async () => {
      const packs = panelStore().packs;
      let index: string | null;
      try {
        // Only the pack's index is read, from the file on disk.
        index = await packs.stagedIndex(uploadId, owner);
      } catch (err) {
        await store.remove(owner, uploadId).catch(() => {});
        throw err;
      }
      if (index === null) return null;
      // Kept under its id so createServer can find it later; the upload's
      // record goes with that.
      await packs.keep(uploadId, owner);
      await store.remove(owner, uploadId);
      return index;
    });
  });
}
