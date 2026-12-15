import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { HostError } from "../errors";
import { ROOM_CLAIM_MAX_AGE_MS } from "../limits";
import { ROOM_CLAIMS_FOLDER } from "../paths";
import {
  assertInodesFor,
  assertOwnerPromise,
  assertRoomFor,
  claimRoom,
  diskKeyOf,
  inRoomTurn,
  promisesNow,
  ROOM_UNKNOWN,
  type DiskKey,
  type Promised,
  type RoomClaims,
} from "./disk-room";

/**
 * Room promised that no upload's record says: what a restore unpacks, a
 * world converted for one, a download. Each promise is a file of its own in
 * the claims folder of the host's data directory (ROOM_CLAIMS_FOLDER),
 * written whole: the bytes (and the inodes a restore makes), the disk they go
 * to, the process that promised them and when, and the user they are for
 * where there is one. A promise is written again as it shrinks (a restore
 * that unpacks) or grows (a download of no said size). Every check
 * of room counts them, in the panel's process and in the backup worker's. A
 * promise goes with its process: it is removed when its work ends, and
 * counts for nothing once its process is gone (no process of its pid, or one
 * started at another time: the panel and a node's runner are pid 1 again
 * after every restart of their containers) or it is older than the longest a
 * job may run (ROOM_CLAIM_MAX_AGE_MS).
 *
 * A claim is written first and checked after: of two processes that promise
 * at once, each sees the other's promise, and at worst both are refused;
 * never are both let in on the same free space.
 */

const CLAIM_FILE = /^claim-[a-f0-9-]{36}\.json$/;
/** A claim being written, or left half-written by a process that died or a disk that filled up. */
const CLAIM_PART_FILE = /^claim-[a-f0-9-]{36}\.json\.part$/;
/** How long writing a claim may take: a part older is left behind, and removed. */
const CLAIM_PART_MAX_AGE_MS = 60_000;
/** A claim is a few numbers: anything larger is none. */
const CLAIM_MAX_BYTES = 4096;
/** A user, as in the names of uploads. */
const OWNER = /^[a-z0-9]{1,64}$/i;

interface ClaimRecord {
  bytes: number;
  /** The files and folders still to be made (a restore's). */
  inodes?: number;
  disk: DiskKey;
  pid: number;
  /** When the process that claimed was started, by its clock (PROCESS_STARTED_AT). */
  processStartedAt?: number;
  startedAt: number;
  /** The user the bytes are for: they count among what that user promised (promisedBy). */
  owner?: string;
  /** The file the bytes go to: what of it is there is promised no more. */
  file?: string;
}

/** When this process was started, by the clock. */
export const PROCESS_STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);

/** How far two readings of this process's start may be apart (copies of this module read it at other times). */
const SAME_PROCESS_MS = 1000;
/**
 * How far /proc's start of a process may be from the clock's: its boot time
 * is in whole seconds, and clocks are set. A process started within this
 * after a claim counts as the one that made it: that only keeps a claim of a
 * process that is gone counted for longer (until ROOM_CLAIM_MAX_AGE_MS at
 * most), which refuses room; it never lets room in that is promised.
 */
const SAME_START_MS = 10_000;
/** USER_HZ where the kernel does not say: 100, Linux's on every platform but alpha and ia64. */
const CLOCK_TICKS_USUAL = 100;
/** The entry of the auxiliary vector that says USER_HZ (AT_CLKTCK). */
const AT_CLKTCK = 17;
/** The entry that ends the auxiliary vector (AT_NULL). */
const AT_NULL = 0;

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
    (c.processStartedAt === undefined || (typeof c.processStartedAt === "number" && Number.isFinite(c.processStartedAt))) &&
    (c.inodes === undefined || whole(c.inodes)) &&
    (c.owner === undefined || (typeof c.owner === "string" && OWNER.test(c.owner))) &&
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

let bootedAt: Promise<number | null> | undefined;
let ticksPerSecond: Promise<number> | undefined;

/** The bytes of a word of this process: 4 on 32-bit platforms, 8 on the others. */
function wordBytes(): 4 | 8 {
  return ["arm", "ia32", "mips", "mipsel", "ppc"].includes(process.arch) ? 4 : 8;
}

/**
 * USER_HZ as an auxiliary vector says it (AT_CLKTCK), read in words of
 * `word` bytes in the byte order `littleEndian` says; null where it says none.
 */
export function clockTicksOf(auxv: Uint8Array, word: 4 | 8 = wordBytes(), littleEndian = os.endianness() === "LE"): number | null {
  const view = new DataView(auxv.buffer, auxv.byteOffset, auxv.byteLength);
  const read = (at: number) => (word === 8 ? Number(view.getBigUint64(at, littleEndian)) : view.getUint32(at, littleEndian));
  for (let at = 0; at + 2 * word <= auxv.byteLength; at += 2 * word) {
    const type = read(at);
    if (type === AT_NULL) break;
    if (type !== AT_CLKTCK) continue;
    const ticks = read(at + word);
    return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : null;
  }
  return null;
}

/**
 * Clock ticks per second of the times in /proc (USER_HZ), read once: as the
 * kernel gave it to this process at its start (AT_CLKTCK in
 * /proc/self/auxv, what `getconf CLK_TCK` says), else Linux's usual 100.
 */
export function clockTicks(): Promise<number> {
  ticksPerSecond ??= readFile("/proc/self/auxv").then(
    (auxv) => clockTicksOf(auxv) ?? CLOCK_TICKS_USUAL,
    () => CLOCK_TICKS_USUAL,
  );
  return ticksPerSecond;
}

/** When the machine was booted, by the clock, as /proc says (Linux); null where it does not. */
function bootTime(): Promise<number | null> {
  bootedAt ??= readFile("/proc/stat", "utf-8").then(
    (text) => {
      const seconds = /^btime (\d+)$/m.exec(text);
      return seconds ? Number(seconds[1]) * 1000 : null;
    },
    () => null,
  );
  return bootedAt;
}

/** When the process `pid` was started, by the clock, as /proc says (Linux); null where it cannot be told. */
async function startOf(pid: number): Promise<number | null> {
  if (process.platform !== "linux") return null;
  const boot = await bootTime();
  if (boot === null) return null;
  try {
    const line = await readFile(`/proc/${pid}/stat`, "utf-8");
    // "<pid> (<name>) <state> ...": the name may hold blanks and brackets.
    // The start is the line's field 22, the 20th after the name.
    const ticks = Number(line.slice(line.lastIndexOf(")") + 2).split(" ")[19]);
    return Number.isSafeInteger(ticks) && ticks >= 0 ? boot + (ticks * 1000) / (await clockTicks()) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process that made `claim` is gone: there is no process of its
 * pid, or the one there is was started at another time.
 */
async function claimantGone(claim: ClaimRecord): Promise<boolean> {
  if (claim.pid === process.pid) {
    // This process's pid: its own claim only if it was made since it started.
    return claim.processStartedAt !== undefined
      ? Math.abs(claim.processStartedAt - PROCESS_STARTED_AT) > SAME_PROCESS_MS
      : claim.startedAt < PROCESS_STARTED_AT - SAME_PROCESS_MS;
  }
  if (!alive(claim.pid)) return true;
  // A process started after the claim was made did not make it.
  const started = await startOf(claim.pid);
  return started !== null && started > claim.startedAt + SAME_START_MS;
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
    if (CLAIM_PART_FILE.test(name)) {
      // Never renamed into place: it promises nothing, and goes once it is old.
      const part = path.resolve(folder, name);
      const seen = await lstat(part).catch(() => null);
      if (seen?.isFile() && now - seen.mtimeMs > CLAIM_PART_MAX_AGE_MS) await rm(part, { force: true }).catch(() => {});
      continue;
    }
    if (!CLAIM_FILE.test(name)) continue;
    const file = path.resolve(folder, name);
    const claim = await readClaim(file);
    if (!claim) continue;
    if (now - claim.startedAt > ROOM_CLAIM_MAX_AGE_MS || (await claimantGone(claim))) {
      await rm(file, { force: true }).catch(() => {});
      continue;
    }
    let bytes = claim.bytes;
    if (claim.file) {
      const written = await lstat(claim.file).catch(() => null);
      if (written?.isFile()) bytes -= written.size;
    }
    const inodes = claim.inodes ?? 0;
    if (bytes > 0 || inodes > 0) {
      claims.set(file, {
        bytes: Math.max(0, bytes),
        ...(inodes > 0 ? { inodes } : {}),
        disk: claim.disk,
        ...(claim.owner ? { owner: claim.owner } : {}),
      });
    }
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
  /** The files and folders that are to be made there (a restore's): checked against the inodes free, as bytes are. */
  inodes?: number;
  /** Where they go, for the refusal: "for this download". */
  what: string;
  /** The user the bytes are for, if they are one's: they count among what that user promised. */
  owner?: string;
  /** The one file the bytes go to, if there is one: what of it is written is promised no more. */
  file?: string;
  freeBytes?: (dir: string) => Promise<number>;
}

/**
 * A promise of room (claimRoomFor). Called, it is taken back: once the bytes
 * are written, or will not be.
 */
export interface RoomClaim {
  (): Promise<void>;
  /**
   * Promises `bytes` (and `inodes`) from now on, in place of what was. More
   * than before is checked as the first promise was, for what of it is not
   * written yet: refused, the promise stays as it was. Less is never refused.
   * Once the promise is taken back, nothing.
   */
  resize(bytes: number, inodes?: number): Promise<void>;
}

/**
 * Promises `bytes` (and `inodes`) on the disk of `dir`, and then checks that
 * they fit there with their margin besides what every other promise on that
 * disk takes (see assertRoomFor, assertInodesFor), and, for a user's bytes,
 * that what that user has promised stays within what one upload may hold
 * (assertOwnerPromise): refused, the promise is taken back at once. Says the
 * promise (RoomClaim).
 */
export async function claimRoomFor(request: ClaimRequest): Promise<RoomClaim> {
  const { claims, dir, what, owner, file, freeBytes } = request;
  if (owner !== undefined && !OWNER.test(owner)) throw new HostError("INVALID_NAME", "Not a user");
  watchClaims(claims);
  const disk = await diskKeyOf(dir);
  if (!disk) {
    throw new HostError("REFUSED", "The disk the bytes would go to could not be told", { reason: ROOM_UNKNOWN });
  }
  await mkdir(claims, { recursive: true });
  const claimFile = path.join(path.resolve(claims), `claim-${randomUUID()}.json`);
  const startedAt = Date.now();
  let promised = { bytes: request.bytes, inodes: request.inodes ?? 0 };
  let taken = false;
  /** The write of the claim under way: taken back, the claim is removed once it is done. */
  let writing: Promise<void> = Promise.resolve();

  function write(next: { bytes: number; inodes: number }): Promise<void> {
    const done = writeWhole(next);
    writing = done.catch(() => {});
    return done;
  }

  /** Writes the claim whole under another name, then renames it: a claim is read whole or not at all. */
  async function writeWhole(next: { bytes: number; inodes: number }): Promise<void> {
    const record: ClaimRecord = {
      bytes: next.bytes,
      ...(next.inodes > 0 ? { inodes: next.inodes } : {}),
      disk: disk!,
      pid: process.pid,
      processStartedAt: PROCESS_STARTED_AT,
      startedAt,
      ...(owner !== undefined ? { owner } : {}),
      ...(file !== undefined ? { file: path.resolve(file) } : {}),
    };
    const part = `${claimFile}.part`;
    await rm(part, { force: true });
    await writeFile(part, JSON.stringify(record), { flag: "wx" });
    try {
      await rename(part, claimFile);
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** Checks the promise as it is written now: what of it is not written yet, with every other promise read after it. */
  async function check(next: { bytes: number; inodes: number }): Promise<void> {
    const written = file ? await lstat(file).catch(() => null) : null;
    const rest = Math.max(0, next.bytes - (written?.isFile() ? written.size : 0));
    const promises = await promisesNow();
    await assertRoomFor(dir, rest, what, freeBytes, claimFile, promises);
    await assertInodesFor(dir, next.inodes, what, claimFile, promises);
    if (owner !== undefined) await assertOwnerPromise(owner, rest, claimFile, undefined, promises);
  }

  const takeBack = async () => {
    if (taken) return;
    taken = true;
    await writing;
    await rm(claimFile, { force: true }).catch((err) =>
      console.warn(`[disk] Could not take back the room promised in ${claimFile}:`, err),
    );
  };

  const resize = (bytes: number, inodes = 0) =>
    inRoomTurn(async () => {
      if (taken) return;
      const before = promised;
      const next = { bytes: Math.max(0, bytes), inodes: Math.max(0, inodes) };
      await write(next);
      promised = next;
      if (next.bytes <= before.bytes && next.inodes <= before.inodes) return;
      try {
        await check(next);
      } catch (err) {
        if (!taken) {
          await write(before).catch((e) => console.warn(`[disk] Could not put back the room promised in ${claimFile}:`, e));
        }
        promised = before;
        throw err;
      }
    });

  return inRoomTurn(async () => {
    await write(promised);
    try {
      await check(promised);
    } catch (err) {
      await takeBack();
      throw err;
    }
    return Object.assign(takeBack, { resize });
  });
}
