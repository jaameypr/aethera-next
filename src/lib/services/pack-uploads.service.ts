import "server-only";

import { uploadMaxBytes } from "@/host/limits";
import type { OpenUploadLimits } from "@/host/types";
import { badRequest, HttpError } from "@/lib/api/errors";
import { panelStore } from "@/lib/hosts";
import { describeMrpackIndex, type ResolvedPackInfo } from "@/lib/services/pack-resolution.service";
import { OPEN_UPLOADS_PER_USER, UPLOAD_IDLE_MS } from "@/lib/services/server-uploads.service";
import { cancelledUpload, rememberCancel, wasCancelled } from "@/lib/services/upload-tombstones";

/**
 * Modpack files (.mrpack) uploaded in pieces for a new server.
 *
 * They arrive in the panel's store (PanelStore.packUploads) as any upload in
 * pieces does: a user has at most OPEN_UPLOADS_PER_USER of them open, the
 * first piece declares the size and the disk must have room for it, and no
 * piece takes the file past that size. Once whole, the upload is read for
 * its index and kept for the server (PanelStore.packs). A kept pack keeps
 * its place among the user's open uploads until a server takes it or it is
 * swept: a user cannot fill the disk with packs that wait.
 */

const PACK_TARGET = { kind: "pack", id: "mrpack" } as const;
const PACK_PURPOSE = "mrpack";
const UPLOAD_ID = /^[a-f0-9-]{36}$/;

// On globalThis, so that the routes share it where each has its own copy of this module.
const shared = globalThis as typeof globalThis & {
  __aetheraPackUploadTurns?: Map<string, Promise<void>>;
  __aetheraTakenPacks?: Set<string>;
};
/** One upload's pieces and finish, one after the other. */
const turns = (shared.__aetheraPackUploadTurns ??= new Map());
/** The kept packs a server is being made with, as `owner:uploadId` (see takeKeptPack). */
const taken = (shared.__aetheraTakenPacks ??= new Set());

const takenKey = (owner: string, uploadId: string) => `${owner}:${uploadId}`;

/** The ids of the user's kept packs a server is being made with. */
function takenBy(owner: string): string[] {
  const prefix = `${owner}:`;
  return [...taken].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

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

/**
 * The user's open uploads, and their packs that are kept: each takes a place.
 * A new upload that finds the places taken only by kept packs lets the
 * oldest go: the newest pack is the one the user means to use. A pack a
 * server is being made with counts as open: it takes its place and is never
 * let go of.
 */
function limits(owner: string): OpenUploadLimits {
  return {
    maxOpen: OPEN_UPLOADS_PER_USER,
    idleMs: UPLOAD_IDLE_MS,
    alsoOpen: () => takenBy(owner),
    kept: {
      ids: () => panelStore().packs.kept(owner),
      async letGo(uploadId) {
        console.info(`[mrpack] The kept pack ${uploadId} of ${owner} makes room for a new upload`);
        await panelStore().packs.remove(uploadId, owner);
      },
    },
  };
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
  return inTurn(`${owner}:${uploadId}`, async () => {
    // A first piece that was on its way when the upload was cancelled starts nothing again.
    if (offset === 0 && (await wasCancelled("pack", owner, uploadId))) throw cancelledUpload();
    return panelStore().packUploads.append(
      owner,
      uploadId,
      offset,
      data,
      { target: PACK_TARGET, purpose: PACK_PURPOSE, size },
      { max: uploadMaxBytes(), ...limits(owner) },
    );
  });
}

/**
 * Removes the user's kept pack `uploadId`, one no server took: the wizard
 * lets go of a pack it replaced or no longer uses. Only the user's own: a
 * pack of another user's under the same id is none of theirs (NOT_FOUND).
 * One a server is being made with is left to it (409).
 *
 * It is also the cancel of an upload that has not arrived whole: the staged
 * pieces go, and a first piece of that upload still on its way is refused
 * (410, see upload-tombstones). With neither a kept pack nor a staged upload
 * the answer is 404, the tombstone is left all the same.
 */
export function discardKeptPack(owner: string, uploadId: unknown): Promise<void> {
  checkId(uploadId);
  return inTurn(`${owner}:${uploadId}`, () =>
    panelStore().packUploads.inOwnerTurn(owner, async () => {
      const packs = panelStore().packs;
      const isKept = (await packs.kept(owner)).includes(uploadId);
      if (isKept && taken.has(takenKey(owner, uploadId))) throw new HttpError(409, PACK_IN_USE);
      await rememberCancel("pack", owner, uploadId);
      await panelStore().packUploads.remove(owner, uploadId);
      if (!isKept) throw new HttpError(404, "There is no such pack");
      await packs.remove(uploadId, owner);
    }),
  );
}

const PACK_IN_USE = "A server is being created with this modpack file";

/** A kept pack a server is being made with: its file, and the call that gives it back. */
export interface TakenPack {
  stream: ReadableStream<Uint8Array>;
  /** Gives the pack back: kept, or removed by whoever took it, it can be let go of again. */
  release(): void;
}

/**
 * Takes the user's kept pack `uploadId` for a server that is being made, in
 * the user's turn: a new upload of theirs then counts it as open and never
 * lets go of it, nor does a discard, until it is given back. Says its file,
 * or null when there is no such pack, or another server is being made with
 * it.
 */
export function takeKeptPack(owner: string, uploadId: string): Promise<TakenPack | null> {
  checkId(uploadId);
  return panelStore().packUploads.inOwnerTurn(owner, async () => {
    const key = takenKey(owner, uploadId);
    if (taken.has(key)) return null;
    taken.add(key);
    let stream: ReadableStream<Uint8Array> | null = null;
    try {
      stream = await panelStore().packs.open(uploadId, owner);
    } finally {
      if (!stream) taken.delete(key);
    }
    if (!stream) return null;
    let given = false;
    return {
      stream,
      release() {
        if (given) return;
        given = true;
        taken.delete(key);
      },
    };
  });
}

/** Packs taken (for tests: 0 when none is). */
export function takenPacks(): number {
  return taken.size;
}

/**
 * Reads the index of the user's modpack upload once all of it has arrived,
 * and keeps the file for the server it is for. Says what the index says of
 * the pack, or null when there is no such upload. A file that is no modpack,
 * or whose index says nothing a server can be made of, is removed (its
 * place among the user's open uploads is free again) and refused: nothing is
 * kept that no page can name.
 */
export function finishPackUpload(owner: string, uploadId: unknown): Promise<ResolvedPackInfo | null> {
  checkId(uploadId);
  return inTurn(`${owner}:${uploadId}`, async () => {
    const store = panelStore().packUploads;
    const upload = await store.get(owner, uploadId);
    if (!upload || upload.target.kind !== PACK_TARGET.kind) return null;
    if (upload.arrived !== upload.size) throw new HttpError(409, "Not all of the upload has arrived");

    return store.admit(owner, uploadId, limits(owner), async () => {
      const packs = panelStore().packs;
      let info: ResolvedPackInfo;
      try {
        // Only the pack's index is read, from the file on disk.
        const index = await packs.stagedIndex(uploadId, owner);
        if (index === null) return null;
        info = describeMrpackIndex(index);
      } catch (err) {
        await store.remove(owner, uploadId).catch(() => {});
        throw err;
      }
      // Kept under its id so createServer can find it later; the upload's
      // record goes with that.
      await packs.keep(uploadId, owner);
      await store.remove(owner, uploadId);
      return info;
    });
  });
}
