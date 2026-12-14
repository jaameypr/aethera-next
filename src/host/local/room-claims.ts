import { randomUUID } from "node:crypto";
import path from "node:path";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { HostError } from "../errors";
import { ROOM_CLAIM_MAX_AGE_MS } from "../limits";
import { ROOM_CLAIMS_FOLDER } from "../paths";
import {
  assertRoomFor,
  claimRoom,
  diskKeyOf,
  inRoomTurn,
  ROOM_UNKNOWN,
  type DiskKey,
  type Promised,
  type RoomClaims,
} from "./disk-room";

/**
 * Room promised that no upload's record says: what a restore unpacks, a
 * world converted for one, a download. Each promise is a file of its own in
 * the claims folder of the host's data directory (ROOM_CLAIMS_FOLDER),
 * written whole: the bytes, the disk they go to, the process that promised
 * them and when. Every check of room counts them, in the panel's process and
 * in the backup worker's. A promise goes with its process: it is removed
 * when its work ends, and counts for nothing once its process is gone or it
 * is older than the longest a job may run (ROOM_CLAIM_MAX_AGE_MS).
 *
 * A claim is written first and checked after: of two processes that promise
 * at once, each sees the other's promise, and at worst both are refused;
 * never are both let in on the same free space.
 */

const CLAIM_FILE = /^claim-[a-f0-9-]{36}\.json$/;
/** A claim is a few numbers: anything larger is none. */
const CLAIM_MAX_BYTES = 4096;

interface ClaimRecord {
  bytes: number;
  disk: DiskKey;
  pid: number;
  startedAt: number;
  /** The file the bytes go to: what of it is there is promised no more. */
  file?: string;
}

/** The claims folder of the host whose data directory is `dataDir`. */
export function claimsFolder(dataDir: string): string {
  return path.join(path.resolve(dataDir), ROOM_CLAIMS_FOLDER);
}

const whole = (value: unknown, least = 0): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= least;

function isClaim(value: unknown): value is ClaimRecord {
  const c = value as Partial<ClaimRecord> | null;
  if (typeof c !== "object" || c === null) return false;
  const d = c.disk as Partial<DiskKey> | undefined;
  return (
    whole(c.bytes) &&
    whole(c.pid, 1) &&
    typeof c.startedAt === "number" &&
    Number.isFinite(c.startedAt) &&
    typeof d === "object" &&
    d !== null &&
    [d.dev, d.type, d.bsize, d.blocks].every((n) => typeof n === "number" && Number.isFinite(n)) &&
    (c.file === undefined || (typeof c.file === "string" && path.isAbsolute(c.file)))
  );
}

/** Whether the process `pid` is there (one this process may not signal is). */
function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

async function readClaim(file: string): Promise<ClaimRecord | null> {
  // Only a plain file of a claim's size: nothing behind a link is read.
  const seen = await lstat(file).catch(() => null);
  if (!seen?.isFile() || seen.size > CLAIM_MAX_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf-8"));
    return isClaim(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * What the claims in `folder` promise, each by the path of its file, with
 * the disk it is on. A claim whose process is gone, or that is older than
 * ROOM_CLAIM_MAX_AGE_MS, counts for nothing and is removed. A folder that
 * cannot be read fails the call.
 */
export async function claimedIn(folder: string, now = Date.now()): Promise<Map<string, Promised>> {
  const claims = new Map<string, Promised>();
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return claims;
    throw err;
  }
  for (const name of names) {
    if (!CLAIM_FILE.test(name)) continue;
    const file = path.resolve(folder, name);
    const claim = await readClaim(file);
    if (!claim) continue;
    if (!alive(claim.pid) || now - claim.startedAt > ROOM_CLAIM_MAX_AGE_MS) {
      await rm(file, { force: true }).catch(() => {});
      continue;
    }
    let bytes = claim.bytes;
    if (claim.file) {
      const written = await lstat(claim.file).catch(() => null);
      if (written?.isFile()) bytes -= written.size;
    }
    if (bytes > 0) claims.set(file, { bytes, disk: claim.disk });
  }
  return claims;
}

/** The claims in the folder `dir()` as a source of promises (see claimRoom). */
export function roomClaims(dir: () => string): RoomClaims {
  return { dir, claims: () => claimedIn(dir()) };
}

// On globalThis, as disk-room's sources: one source for a folder per process.
const watched = ((globalThis as typeof globalThis & { __aetheraWatchedClaims?: Set<string> }).__aetheraWatchedClaims ??=
  new Set());

/** Counts the claims in `folder` in every check of room of this process, from now on. */
export function watchClaims(folder: string): void {
  const resolved = path.resolve(folder);
  if (watched.has(resolved)) return;
  watched.add(resolved);
  claimRoom(roomClaims(() => resolved));
}

export interface ClaimRequest {
  /** The claims folder (claimsFolder of the host's data directory). */
  claims: string;
  /** The folder the bytes go to: the claim is for its disk. */
  dir: string;
  bytes: number;
  /** Where they go, for the refusal: "for this download". */
  what: string;
  /** The one file the bytes go to, if there is one: what of it is written is promised no more. */
  file?: string;
  freeBytes?: (dir: string) => Promise<number>;
}

/**
 * Promises `bytes` on the disk of `dir`, and then checks that they fit there
 * with their margin besides what every other promise on that disk takes (see
 * assertRoomFor); refused, the promise is taken back at once. Says the call
 * that takes the promise back once the bytes are written, or will not be.
 */
export async function claimRoomFor(request: ClaimRequest): Promise<() => Promise<void>> {
  const { claims, dir, bytes, what, file, freeBytes } = request;
  watchClaims(claims);
  const disk = await diskKeyOf(dir);
  if (!disk) {
    throw new HostError("REFUSED", "The disk the bytes would go to could not be told", { reason: ROOM_UNKNOWN });
  }
  await mkdir(claims, { recursive: true });
  const claimFile = path.join(path.resolve(claims), `claim-${randomUUID()}.json`);
  let taken = false;
  const takeBack = async () => {
    if (taken) return;
    taken = true;
    await rm(claimFile, { force: true }).catch((err) =>
      console.warn(`[disk] Could not take back the room promised in ${claimFile}:`, err),
    );
  };
  return inRoomTurn(async () => {
    const record: ClaimRecord = {
      bytes,
      disk,
      pid: process.pid,
      startedAt: Date.now(),
      ...(file !== undefined ? { file: path.resolve(file) } : {}),
    };
    // Written whole under another name, then renamed: a claim is read whole or not at all.
    const part = `${claimFile}.part`;
    await writeFile(part, JSON.stringify(record), { flag: "wx" });
    try {
      await rename(part, claimFile);
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      throw err;
    }
    try {
      await assertRoomFor(dir, bytes, what, freeBytes, claimFile);
    } catch (err) {
      await takeBack();
      throw err;
    }
    return takeBack;
  });
}
