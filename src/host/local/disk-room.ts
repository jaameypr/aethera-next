import path from "node:path";
import { stat, statfs } from "node:fs/promises";
import { HostError } from "../errors";
import { receiveMargin } from "../limits";

/**
 * Whether a disk has room for what is to be written to it, with a margin
 * left free besides. Used by the host and by the backup worker, which is
 * built from this code: nothing here loads more than the file system.
 *
 * What is promised to a disk and not written yet counts as taken: an upload
 * in pieces that is open has the rest of its declared size to come, a
 * download its rest. Whatever promises room says so here (claimRoom), and
 * every check of this process subtracts what the others promised on the same
 * disk. A check and the promise it lets in are one step (inRoomTurn): two
 * uploads at once cannot both be let in on the same free space.
 */

const MIB = 1024 * 1024;

/** Bytes free on the disk a directory is on. */
export async function diskFree(dir: string): Promise<number> {
  const fs = await statfs(dir);
  return Number(fs.bavail) * Number(fs.bsize);
}

/** What a refusal for want of room is named for the page that says it in the user's language. */
export const NO_DISK_ROOM = "NO_DISK_ROOM";

/**
 * Bytes promised to the folder `dir()` and not written yet, each by a key of
 * its own (the path of the file they go to): two sources for one folder name
 * the same promise by the same key, and it is counted once.
 */
export interface RoomClaims {
  dir(): string;
  claims(): Promise<Map<string, number>> | Map<string, number>;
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

/** The device a directory is on; null if it is not there. */
async function deviceOf(dir: string): Promise<number | null> {
  return stat(dir).then(
    (s) => s.dev,
    () => null,
  );
}

/**
 * The bytes promised on the disk `dir` is on, by every source of this
 * process, but for the promise `except`.
 */
export async function promisedOn(dir: string, except?: string): Promise<number> {
  const device = await deviceOf(dir);
  if (device === null) return 0;
  const promised = new Map<string, number>();
  for (const source of [...sources]) {
    let folder: string;
    try {
      folder = path.resolve(source.dir());
    } catch {
      continue;
    }
    if ((await deviceOf(folder)) !== device) continue;
    const claims = await Promise.resolve()
      .then(() => source.claims())
      .catch(() => new Map<string, number>());
    for (const [key, bytes] of claims) {
      if (Number.isSafeInteger(bytes) && bytes > 0) promised.set(key, bytes);
    }
  }
  if (except !== undefined) promised.delete(except);
  let sum = 0;
  for (const bytes of promised.values()) sum += bytes;
  return sum;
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
): Promise<void> {
  const free = await freeBytes(dir);
  const promised = await promisedOn(dir, except);
  const needed = size + receiveMargin(size);
  if (needed > free - promised) {
    const text = `Not enough free space ${what}`;
    console.warn(
      `[disk] ${text}: ${Math.ceil(needed / MIB)} MiB needed (with room to spare), ${Math.floor(free / MIB)} MiB free` +
        (promised > 0 ? `, ${Math.ceil(promised / MIB)} MiB of it promised to uploads under way` : ""),
    );
    throw new HostError("REFUSED", text, { reason: NO_DISK_ROOM });
  }
}
