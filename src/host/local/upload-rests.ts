import path from "node:path";
import { readdir, readFile, stat } from "node:fs/promises";
import { UPLOAD_IDLE_MS, uploadMaxBytes } from "../limits";
import type { PieceUploadRecord } from "../types";
import type { Promised, RoomClaims } from "./disk-room";

/**
 * What the uploads in pieces in a folder still have to bring, read from the
 * folder alone: the panel's process and the backup worker count it the same.
 * An upload is `upload-<owner>-<id>.tmp`, what has arrived of it, and
 * `upload-<owner>-<id>.json`, its record with the size it declared.
 */

/** A record, with the owner it is of. */
export const UPLOAD_RECORD_FILE = /^upload-([a-z0-9]{1,64})-[a-f0-9-]{36}\.json$/;

export function isUploadRecord(value: unknown): value is PieceUploadRecord {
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

function isMissing(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "ENOENT";
}

/**
 * The rest of the declared size of each upload in `folder` that is open (a
 * piece arrived within UPLOAD_IDLE_MS, or its record was written then), by
 * the path of its file, with its owner. One idle for longer is not read: it
 * is asked again when it comes back. A record that cannot be read counts as
 * the most an upload may hold, less what has arrived: what cannot be read is
 * not let in as nothing. A folder that cannot be read fails the call.
 */
export async function openRests(folder: string, now = Date.now()): Promise<Map<string, Promised>> {
  const rests = new Map<string, Promised>();
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (err) {
    if (isMissing(err)) return rests;
    throw err;
  }
  const since = now - UPLOAD_IDLE_MS;
  for (const name of names) {
    const match = UPLOAD_RECORD_FILE.exec(name);
    if (!match) continue;
    const json = path.join(folder, name);
    const tmp = path.resolve(folder, `${name.slice(0, -".json".length)}.tmp`);
    // When it was written is looked at first: the record of an idle upload is not read.
    const file = await stat(tmp).catch((err: unknown) => (isMissing(err) ? null : Promise.reject(err)));
    const written = file ?? (await stat(json).catch((err: unknown) => (isMissing(err) ? null : Promise.reject(err))));
    if (!written || written.mtimeMs < since) continue;

    let declared: number | null = null;
    try {
      const parsed: unknown = JSON.parse(await readFile(json, "utf-8"));
      if (isUploadRecord(parsed)) declared = parsed.size;
    } catch (err) {
      // Removed since it was seen: nothing promised.
      if (isMissing(err)) continue;
    }
    const arrived = file?.size ?? 0;
    const rest = (declared ?? uploadMaxBytes()) - arrived;
    if (rest > 0) rests.set(tmp, { bytes: rest, owner: match[1] });
  }
  return rests;
}

/** The uploads in pieces in the folder `dir()` as a source of promises (see claimRoom). */
export function uploadRests(dir: () => string): RoomClaims {
  return { dir, claims: () => openRests(dir()) };
}
