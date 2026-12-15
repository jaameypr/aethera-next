import path from "node:path";
import { stat, statfs } from "node:fs/promises";
import { HostError } from "../errors";
import { receiveMargin, uploadMaxBytes } from "../limits";

/**
 * Whether a disk has room for what is to be written to it, with a margin
 * left free besides. Used by the host and by the backup worker, which is
 * built from this code: nothing here loads more than the file system.
 *
 * What is promised to a disk and not written yet counts as taken: an upload
 * in pieces that is open has the rest of its declared size to come, a
 * download its rest, a restore what it unpacks. Whatever promises room says
 * so here (claimRoom): the uploads by their records (local/upload-rests), the
 * rest by claim files (local/room-claims). Both are files on the disk, so the
 * panel's process and the backup worker's see the same promises. Every check
 * subtracts what the others promised on the same disk. A check and the
 * promise it lets in are one step (inRoomTurn) in a process; across
 * processes each promises first and checks after (see room-claims).
 */

const MIB = 1024 * 1024;

/** Bytes free on the disk a directory is on. */
export async function diskFree(dir: string): Promise<number> {
  const fs = await statfs(dir);
  return Number(fs.bavail) * Number(fs.bsize);
}

/** What a refusal for want of room is named for the page that says it in the user's language. */
export const NO_DISK_ROOM = "NO_DISK_ROOM";

/** A refusal because the room promised on a disk could not be read: no room is let in unknown. */
export const ROOM_UNKNOWN = "ROOM_UNKNOWN";

/** A refusal because a user's uploads under way promise more than one upload may hold. */
export const UPLOADS_PROMISED = "UPLOADS_PROMISED";

/**
 * Which disk a folder is on: its device, and what statfs says of its file
 * system. Two folders are on the same disk when their devices are the same,
 * or when type, block size and blocks are (a btrfs subvolume, a bind mount
 * of the disk: devices of their own, free space of one).
 */
export interface DiskKey {
  dev: number;
  type: number;
  bsize: number;
  blocks: number;
}

/** The disk `dir` is on; null if it is not there. */
export async function diskKeyOf(dir: string): Promise<DiskKey | null> {
  try {
    const [seen, fs] = await Promise.all([stat(dir), statfs(dir)]);
    return { dev: Number(seen.dev), type: Number(fs.type), bsize: Number(fs.bsize), blocks: Number(fs.blocks) };
  } catch {
    return null;
  }
}

export function sameDisk(a: DiskKey, b: DiskKey): boolean {
  if (a.dev === b.dev) return true;
  return a.blocks > 0 && a.type === b.type && a.bsize === b.bsize && a.blocks === b.blocks;
}

/**
 * Bytes promised and not written yet, by the user they are promised for
 * where there is one, on the disk `disk` (the disk of the source's folder
 * when not said); and inodes, the files and folders a restore is still to
 * make there.
 */
export interface Promised {
  bytes: number;
  inodes?: number;
  owner?: string;
  disk?: DiskKey;
}

/**
 * Promises of room kept in the folder `dir()`, each by a key of its own (the
 * path of the file they go to, or of the claim): two sources for one folder
 * are read once, and a promise named by two sources is counted once. A
 * source that cannot be read fails the check (ROOM_UNKNOWN).
 */
export interface RoomClaims {
  dir(): string;
  claims(): Promise<Map<string, Promised>> | Map<string, Promised>;
}

/** Calls with the same key run one after the other; the entry is gone when none is left. */
type Turns = Map<string, Promise<void>>;

// On globalThis: Next.js may build this module more than once in one process,
// and every copy must see the same promises and wait for the same turn.
const shared = globalThis as typeof globalThis & {
  __aetheraRoomClaims?: Set<RoomClaims>;
  __aetheraRoomTurns?: Turns;
};
const sources = (shared.__aetheraRoomClaims ??= new Set());
const turns = (shared.__aetheraRoomTurns ??= new Map());

/** Says that `source` promises room; the call it gives back takes that back. */
export function claimRoom(source: RoomClaims): () => void {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

/**
 * Runs `work` in the one turn every check of room and the promise it lets in
 * take in this process, one after the other. Nothing in `work` may wait for
 * another turn of room.
 */
export function inRoomTurn<T>(work: () => Promise<T>): Promise<T> {
  const key = "room";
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

/** Turns of room taken or waited for (for tests: 0 when idle). */
export function openRoomTurns(): number {
  return turns.size;
}

interface Counted {
  bytes: number;
  inodes: number;
  owner?: string;
  disk: DiskKey | null;
}

/**
 * Every promise of every source of this process as read at one time, each
 * once, with the disk it is on (promisesNow). One check that asks more than
 * one question of them reads them once.
 */
export type PromisesNow = ReadonlyMap<string, Counted>;

/** Reads every promise of every source of this process (see PromisesNow); fails as a source that cannot be read. */
export function promisesNow(): Promise<PromisesNow> {
  return allPromises();
}

async function allPromises(): Promise<Map<string, Counted>> {
  // One source per folder: copies of a module, and stores made again, name the same folder.
  const byFolder = new Map<string, RoomClaims>();
  for (const source of [...sources]) {
    let folder: string;
    try {
      folder = path.resolve(source.dir());
    } catch {
      continue;
    }
    if (!byFolder.has(folder)) byFolder.set(folder, source);
  }
  const all = new Map<string, Counted>();
  for (const [folder, source] of byFolder) {
    let claims: Map<string, Promised>;
    try {
      claims = await source.claims();
    } catch (err) {
      console.warn(`[disk] The room promised in ${folder} could not be read:`, err);
      throw new HostError("REFUSED", "The room promised on the disk could not be read; try again later", {
        reason: ROOM_UNKNOWN,
      });
    }
    let folderDisk: DiskKey | null | undefined;
    for (const [key, promised] of claims) {
      const bytes = Number.isSafeInteger(promised.bytes) && promised.bytes > 0 ? promised.bytes : 0;
      const inodes = Number.isSafeInteger(promised.inodes) && promised.inodes! > 0 ? promised.inodes! : 0;
      if (bytes === 0 && inodes === 0) continue;
      let disk = promised.disk ?? null;
      if (!disk) disk = folderDisk === undefined ? (folderDisk = await diskKeyOf(folder)) : folderDisk;
      all.set(key, { bytes, inodes, owner: promised.owner, disk });
    }
  }
  return all;
}

/**
 * The bytes promised on the disk `dir` is on, by every source of this
 * process, but for the promise `except`: of `promises`, or as they are now.
 */
export async function promisedOn(dir: string, except?: string, promises?: PromisesNow): Promise<number> {
  const disk = await diskKeyOf(dir);
  if (disk === null) return 0;
  let sum = 0;
  for (const [key, promised] of promises ?? (await allPromises())) {
    if (key === except || !promised.disk || !sameDisk(promised.disk, disk)) continue;
    sum += promised.bytes;
  }
  return sum;
}

/**
 * The inodes promised on the disk `dir` is on (files and folders restores are
 * still to make there), by every source of this process, but for the promise
 * `except`: of `promises`, or as they are now.
 */
export async function inodesPromisedOn(dir: string, except?: string, promises?: PromisesNow): Promise<number> {
  const disk = await diskKeyOf(dir);
  if (disk === null) return 0;
  let sum = 0;
  for (const [key, promised] of promises ?? (await allPromises())) {
    if (key === except || !promised.disk || !sameDisk(promised.disk, disk)) continue;
    sum += promised.inodes;
  }
  return sum;
}

/** Inodes left free besides what a restore makes: 1024, and 5 % of a large number. */
export const inodeMargin = (inodes: number) => Math.max(1024, Math.ceil(inodes * 0.05));

/** Inodes free on the disk a directory is on; Infinity on a file system that does not count them (files 0). */
export async function inodesFree(dir: string): Promise<number> {
  const fs = await statfs(dir);
  return Number(fs.files) > 0 ? Number(fs.ffree) : Infinity;
}

/**
 * Refuses `inodes` files and folders that would not fit into what the disk of
 * `dir` has free with their margin (inodeMargin), less what the sources of
 * this process promised on it but for `except`: as a refusal named
 * NO_DISK_ROOM, as for bytes (assertRoomFor).
 */
export async function assertInodesFor(
  dir: string,
  inodes: number,
  what: string,
  except?: string,
  promises?: PromisesNow,
  free: (dir: string) => Promise<number> = inodesFree,
): Promise<void> {
  if (inodes <= 0) return;
  const left = await free(dir);
  if (!Number.isFinite(left)) return;
  const promised = await inodesPromisedOn(dir, except, promises);
  if (inodes + inodeMargin(inodes) > left - promised) {
    const text = `Not enough free space ${what}`;
    console.warn(
      `[disk] ${text}: ${inodes + inodeMargin(inodes)} inodes needed (with room to spare), ${left} free` +
        (promised > 0 ? `, ${promised} of them promised to restores under way` : ""),
    );
    throw new HostError("REFUSED", text, { reason: NO_DISK_ROOM });
  }
}

/** The bytes promised for `owner`, on any disk, but for the promise `except`: of `promises`, or as they are now. */
export async function promisedBy(owner: string, except?: string, promises?: PromisesNow): Promise<number> {
  let sum = 0;
  for (const [key, promised] of promises ?? (await allPromises())) {
    if (key !== except && promised.owner === owner) sum += promised.bytes;
  }
  return sum;
}

/**
 * Refuses `rest` more bytes promised for `owner` when what is promised for
 * them already (but for `except`, the promise `rest` is) would take them
 * past `cap`, the most one upload may hold: a user cannot promise the disk
 * away from everyone else with uploads they never send.
 */
export async function assertOwnerPromise(
  owner: string,
  rest: number,
  except?: string,
  cap: number = uploadMaxBytes(),
  promises?: PromisesNow,
): Promise<void> {
  const promised = await promisedBy(owner, except, promises);
  if (promised + rest > cap) {
    console.warn(
      `[disk] The uploads of ${owner} under way promise ${Math.ceil(promised / MIB)} MiB; ` +
        `${Math.ceil(rest / MIB)} MiB more would pass ${Math.floor(cap / MIB)} MiB`,
    );
    throw new HostError(
      "REFUSED",
      "Your uploads under way already add up to as much as one upload may hold; wait until one has finished",
      { reason: UPLOADS_PROMISED, limit: cap },
    );
  }
}

/**
 * Refuses `size` bytes that would not fit into `dir` with their margin (an
 * archive by default), as a refusal named NO_DISK_ROOM. What the sources of
 * this process promised on the same disk counts as taken, but for the promise
 * `except` (the one `size` is the rest of). `what` says in the refusal where
 * they would go. How much the disk holds is not told to whoever asked: the
 * numbers go to the log.
 */
export async function assertRoomFor(
  dir: string,
  size: number,
  what = "in the backup folder for this archive",
  freeBytes: (dir: string) => Promise<number> = diskFree,
  except?: string,
  promises?: PromisesNow,
): Promise<void> {
  const free = await freeBytes(dir);
  const promised = await promisedOn(dir, except, promises);
  const needed = size + receiveMargin(size);
  if (needed > free - promised) {
    const text = `Not enough free space ${what}`;
    console.warn(
      `[disk] ${text}: ${Math.ceil(needed / MIB)} MiB needed (with room to spare), ${Math.floor(free / MIB)} MiB free` +
        (promised > 0 ? `, ${Math.ceil(promised / MIB)} MiB of it promised to uploads and jobs under way` : ""),
    );
    throw new HostError("REFUSED", text, { reason: NO_DISK_ROOM });
  }
}
