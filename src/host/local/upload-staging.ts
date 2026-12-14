import path from "node:path";
import { mkdir, open as openFile, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { HostError, TooManyUploadsError } from "../errors";
import { PIECE_UPLOAD_FILE, PIECE_UPLOAD_FOLDER } from "../paths";
import { UPLOAD_IDLE_MS } from "../limits";
import type { OpenUploadLimits, PieceUploadRecord, PieceUploads } from "../types";
import { assertRoomFor, claimRoom, inRoomTurn } from "./disk-room";
import { nodeStreamToWeb } from "./files";
import { appendAt, sweepOld } from "./staging";

/**
 * Uploads that arrive in pieces, in a folder of the host's own. Each upload is
 * a file (`upload-<owner>-<id>.tmp`) and a record of what it is for
 * (`upload-<owner>-<id>.json`). The core knows nothing of what an upload is
 * for: the record holds a target and a purpose it only compares.
 */

export { TooManyUploadsError };

export { PIECE_UPLOAD_FILE, PIECE_UPLOAD_FOLDER };

/** Ids are lowercase only: case variants of one id would be two names on some file systems. */
const UPLOAD_ID = /^[a-f0-9-]{36}$/;
const OWNER = /^[a-z0-9]{1,64}$/;
const RECORD_FILE = /^upload-[a-z0-9]{1,64}-[a-f0-9-]{36}\.json$/;
/** A record on its way: written whole under this name, then renamed into place. */
const RECORD_PART = /^upload-[a-z0-9]{1,64}-[a-f0-9-]{36}\.json\.part$/;

/** Calls with the same key run one after the other; the entry is gone when none is left. */
function createChains() {
  const tails = new Map<string, Promise<void>>();
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const run = (tails.get(key) ?? Promise.resolve()).then(fn);
      const tail = run.then(
        () => {},
        () => {},
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return run;
    },
    size: () => tails.size,
  };
}

// An upload's own chain is taken first, an owner's chain inside it, and the
// file's queue (appendAt) inside that; nothing takes them in another order.
// On globalThis: Next.js may build this module more than once in one process
// (per route bundle, per layer, again after a reload in development), and a
// finish and a piece of one owner must still wait for the same turn.
type Chains = ReturnType<typeof createChains>;
const shared = globalThis as typeof globalThis & {
  __aetheraPieceUploadChains?: { upload: Chains; owner: Chains };
};
const { upload: uploadChains, owner: ownerChains } = (shared.__aetheraPieceUploadChains ??= {
  upload: createChains(),
  owner: createChains(),
});

/** The uploads and owners with a call running or waiting (for tests: 0 when idle). */
export function openUploadChains(): number {
  return uploadChains.size() + ownerChains.size();
}

function isMissing(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "ENOENT";
}

function isRecord(value: unknown): value is PieceUploadRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Partial<PieceUploadRecord>;
  return (
    typeof r.target === "object" &&
    r.target !== null &&
    typeof r.target.kind === "string" &&
    typeof r.target.id === "string" &&
    typeof r.purpose === "string" &&
    typeof r.size === "number" &&
    Number.isSafeInteger(r.size) &&
    r.size >= 0
  );
}

function sameRecord(a: PieceUploadRecord, b: PieceUploadRecord): boolean {
  return (
    a.target.kind === b.target.kind &&
    a.target.id === b.target.id &&
    a.purpose === b.purpose &&
    a.size === b.size
  );
}

export interface PieceUploadsOptions {
  /** Bytes free on the disk a directory is on; statfs by default. */
  freeBytes?: (dir: string) => Promise<number>;
}

const FOR_AN_UPLOAD = "for this upload";

export function createPieceUploads(dir: () => string, options: PieceUploadsOptions = {}): PieceUploads {
  function check(owner: unknown, uploadId: unknown): { owner: string; uploadId: string } {
    if (typeof owner !== "string" || !OWNER.test(owner)) {
      throw new HostError("INVALID_NAME", "Not a user an upload can belong to");
    }
    if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) {
      throw new HostError("INVALID_NAME", "Not an upload id");
    }
    return { owner, uploadId };
  }

  const base = (owner: string, uploadId: string) => `upload-${owner}-${uploadId}`;
  const tmpFile = (owner: string, uploadId: string) => path.join(dir(), `${base(owner, uploadId)}.tmp`);
  const jsonFile = (owner: string, uploadId: string) => path.join(dir(), `${base(owner, uploadId)}.json`);
  const chainKey = (owner: string, uploadId: string) => path.resolve(dir(), base(owner, uploadId));

  /** The record of an upload: null if there is none, "damaged" if it does not make sense. */
  async function readRecord(file: string): Promise<PieceUploadRecord | null | "damaged"> {
    let text: string;
    try {
      text = await readFile(file, "utf-8");
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) ? parsed : "damaged";
    } catch {
      return "damaged";
    }
  }

  /** Written under another name and renamed, so a crash leaves the old record or none, never half. */
  async function writeRecord(file: string, record: PieceUploadRecord): Promise<void> {
    const part = `${file}.part`;
    const whole: PieceUploadRecord = {
      target: { kind: record.target.kind, id: record.target.id },
      purpose: record.purpose,
      size: record.size,
    };
    await writeFile(part, JSON.stringify(whole));
    await rename(part, file);
  }

  async function sizeOf(file: string): Promise<number | null> {
    return stat(file).then(
      (s) => s.size,
      () => null,
    );
  }

  /** Ids of this owner whose file was written within `idleMs`. */
  async function openIds(owner: string, idleMs: number): Promise<Set<string>> {
    const ids = new Set<string>();
    let names: string[];
    try {
      names = await readdir(dir());
    } catch {
      return ids;
    }
    const prefix = `upload-${owner}-`;
    const since = Date.now() - idleMs;
    for (const name of names) {
      if (!name.startsWith(prefix) || !PIECE_UPLOAD_FILE.test(name)) continue;
      const seen = await stat(path.join(dir(), name)).catch(() => null);
      if (seen && seen.mtimeMs >= since) ids.add(name.slice(prefix.length, -".tmp".length));
    }
    return ids;
  }

  /** Refuses when the owner has `maxOpen` other uploads open. Call inside the owner's chain. */
  async function assertRoom(owner: string, uploadId: string, limits: OpenUploadLimits): Promise<void> {
    const open = await openIds(owner, limits.idleMs);
    for (const other of limits.alsoOpen()) open.add(other);
    for (const other of (await limits.alsoCounted?.()) ?? []) open.add(other);
    open.delete(uploadId);
    if (open.size >= limits.maxOpen) throw new TooManyUploadsError(limits.maxOpen);
  }

  /**
   * Refuses an upload whose rest (`bytes`) the disk cannot take with the
   * margin an archive leaves: the folder is on the disk servers write to.
   * What the other uploads under way promised on that disk counts as taken
   * (see openRests). Call in the turn of room, and make the upload's promise
   * there: a record, and its first bytes, before the turn is given on.
   */
  function assertDiskRoom(owner: string, uploadId: string, bytes: number): Promise<void> {
    return assertRoomFor(dir(), bytes, FOR_AN_UPLOAD, options.freeBytes, path.resolve(tmpFile(owner, uploadId)));
  }

  /**
   * What the uploads in this folder still have to bring, every user's, by
   * the path of their file: the rest of the declared size of each that is
   * open on its disk (a piece arrived within UPLOAD_IDLE_MS, or its record was
   * written then). One idle for longer is asked again when it comes back.
   */
  async function openRests(): Promise<Map<string, number>> {
    const rests = new Map<string, number>();
    let names: string[];
    try {
      names = await readdir(dir());
    } catch {
      return rests;
    }
    const since = Date.now() - UPLOAD_IDLE_MS;
    for (const name of names) {
      if (!RECORD_FILE.test(name)) continue;
      const record = await readRecord(path.join(dir(), name));
      if (record === null || record === "damaged") continue;
      const tmp = path.resolve(dir(), `${name.slice(0, -".json".length)}.tmp`);
      const file = await stat(tmp).catch(() => null);
      const written = file ?? (await stat(path.join(dir(), name)).catch(() => null));
      if (!written || written.mtimeMs < since) continue;
      const rest = record.size - (file?.size ?? 0);
      if (rest > 0) rests.set(tmp, rest);
    }
    return rests;
  }

  // Every check of room on this disk counts what these uploads promised.
  claimRoom({ dir, claims: openRests });

  /** Whether the upload is open: a piece of it arrived within idleMs, or it is one of alsoOpen. */
  async function isOpenNow(owner: string, uploadId: string, limits: OpenUploadLimits): Promise<boolean> {
    if (limits.alsoOpen().includes(uploadId)) return true;
    const seen = await stat(tmpFile(owner, uploadId)).catch(() => null);
    return seen !== null && seen.mtimeMs >= Date.now() - limits.idleMs;
  }

  async function appendPiece(
    owner: string,
    uploadId: string,
    offset: number,
    data: Uint8Array,
    record: PieceUploadRecord,
    limits: Parameters<PieceUploads["append"]>[5],
  ): Promise<number> {
    const tmp = tmpFile(owner, uploadId);
    const json = jsonFile(owner, uploadId);
    const stored = await readRecord(json);

    if (stored !== null && stored !== "damaged") {
      if (!sameRecord(stored, record)) throw new HostError("REFUSED", "This upload is for another target");
      if (offset + data.byteLength > stored.size) {
        throw new HostError("TOO_LARGE", "The upload is larger than it was declared to be");
      }
      // An upload that is open right now goes on. One that is not (idle
      // longer than idleMs, or its file gone) is open again with this piece,
      // so it is counted like a new one.
      if (await isOpenNow(owner, uploadId, limits)) return appendAt(tmp, offset, data, limits.max);
      return ownerChains.run(owner, async () => {
        await assertRoom(owner, uploadId, limits);
        // The piece is written in the turn: from then on the upload is open, and its rest promised.
        return inRoomTurn(async () => {
          await assertDiskRoom(owner, uploadId, stored.size - offset);
          return appendAt(tmp, offset, data, limits.max);
        });
      });
    }

    if (offset > 0) throw new HostError("NOT_FOUND", "The upload has not been started");

    // A first piece of a new upload.
    if (!isRecord(record)) throw new HostError("REFUSED", "Not a valid upload");
    if (record.size > limits.max || data.byteLength > record.size) {
      throw new HostError("TOO_LARGE", "The upload is larger than it may be");
    }
    // A record that does not parse is replaced only if its file is not there.
    if (stored === "damaged" && (await sizeOf(tmp)) !== null) {
      throw new HostError("REFUSED", "The record of this upload is damaged");
    }

    // One new upload of an owner at a time, so that two first pieces cannot
    // both count the uploads before either file is there.
    return ownerChains.run(owner, async () => {
      await assertRoom(owner, uploadId, limits);

      await mkdir(dir(), { recursive: true });
      // The record is the promise of the rest: written in the turn, so a
      // check after this one counts it.
      return inRoomTurn(async () => {
        await assertDiskRoom(owner, uploadId, record.size);
        await writeRecord(json, record);
        try {
          return await appendAt(tmp, 0, data, limits.max);
        } catch (err) {
          await rm(json, { force: true });
          await rm(tmp, { force: true });
          throw err;
        }
      });
    });
  }

  return {
    append(owner, uploadId, offset, data, record, limits) {
      try {
        check(owner, uploadId);
        if (!Number.isSafeInteger(offset) || offset < 0) {
          throw new HostError("INVALID_NAME", "Not a place in an upload");
        }
      } catch (err) {
        return Promise.reject(err);
      }
      return uploadChains.run(chainKey(owner, uploadId), () =>
        appendPiece(owner, uploadId, offset, data, record, limits),
      );
    },

    admit(owner, uploadId, limits, start) {
      try {
        check(owner, uploadId);
      } catch (err) {
        return Promise.reject(err);
      }
      return ownerChains.run(owner, async () => {
        if (!(await isOpenNow(owner, uploadId, limits))) await assertRoom(owner, uploadId, limits);
        return start();
      });
    },

    async get(owner, uploadId) {
      try {
        check(owner, uploadId);
      } catch {
        return null;
      }
      const record = await readRecord(jsonFile(owner, uploadId));
      if (record === null || record === "damaged") return null;
      const arrived = (await sizeOf(tmpFile(owner, uploadId))) ?? 0;
      return {
        target: { kind: record.target.kind, id: record.target.id },
        purpose: record.purpose,
        size: record.size,
        arrived,
      };
    },

    async list(owner) {
      if (typeof owner !== "string" || !OWNER.test(owner)) {
        throw new HostError("INVALID_NAME", "Not a user an upload can belong to");
      }
      let names: string[];
      try {
        names = await readdir(dir());
      } catch (err) {
        if (isMissing(err)) return [];
        throw err;
      }
      // Each id once, by its record or by its file: an upload whose record
      // cannot be read (or that has none) holds what has arrived of it.
      const prefix = `upload-${owner}-`;
      const ids = new Set<string>();
      for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        if (PIECE_UPLOAD_FILE.test(name)) ids.add(name.slice(prefix.length, -".tmp".length));
        else if (RECORD_FILE.test(name)) ids.add(name.slice(prefix.length, -".json".length));
      }
      const uploads: Array<{ uploadId: string; size: number }> = [];
      for (const uploadId of ids) {
        const record = await readRecord(jsonFile(owner, uploadId));
        if (record !== null && record !== "damaged") {
          uploads.push({ uploadId, size: record.size });
          continue;
        }
        const arrived = await sizeOf(tmpFile(owner, uploadId));
        if (arrived !== null) uploads.push({ uploadId, size: arrived });
      }
      return uploads;
    },

    async open(owner, uploadId) {
      check(owner, uploadId);
      // Opened here, so that a file that is gone fails the call and not the stream.
      let handle;
      try {
        handle = await openFile(tmpFile(owner, uploadId), "r");
      } catch (err) {
        if (isMissing(err)) throw new HostError("NOT_FOUND", "The upload is not there");
        throw err;
      }
      return nodeStreamToWeb(handle.createReadStream());
    },

    fileName(owner, uploadId) {
      check(owner, uploadId);
      return `${base(owner, uploadId)}.tmp`;
    },

    async remove(owner, uploadId) {
      check(owner, uploadId);
      await uploadChains.run(chainKey(owner, uploadId), async () => {
        await rm(tmpFile(owner, uploadId), { force: true });
        await rm(jsonFile(owner, uploadId), { force: true });
      });
    },

    async sweepStaged(maxAgeMs) {
      // A file and its record go together: one stays while the other is young.
      const names = await readdir(dir()).catch(() => [] as string[]);
      const before = Date.now() - maxAgeMs;
      const young = new Set<string>();
      for (const name of names) {
        if (!PIECE_UPLOAD_FILE.test(name) && !RECORD_FILE.test(name)) continue;
        const seen = await stat(path.join(dir(), name)).catch(() => null);
        if (seen && seen.mtimeMs >= before) young.add(name.replace(/\.(tmp|json)$/, ""));
      }
      return sweepOld(
        dir(),
        (name) =>
          RECORD_PART.test(name) ||
          ((PIECE_UPLOAD_FILE.test(name) || RECORD_FILE.test(name)) &&
            !young.has(name.replace(/\.(tmp|json)$/, ""))),
        maxAgeMs,
      );
    },
  };
}
