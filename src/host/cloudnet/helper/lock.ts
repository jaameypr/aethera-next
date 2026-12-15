import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, open, rename, unlink } from "node:fs/promises";

/**
 * An exclusive lock of the root helper's, for its port book and for an
 * update of the runner: a file made with O_CREAT|O_EXCL (mode 0600, in
 * root's folder), holding its holder's pid.
 * Node has no flock(2); this is its equivalent for processes of one user
 * on one machine. A lock whose holder is gone, or that is older than the
 * most systemd lets a helper run (its holder was killed before it could
 * take it away), is taken over.
 *
 * The lock alone keeps helpers apart: the helper's socket lets two run at
 * once (MaxConnections=2), since systemd counts a helper that has answered
 * until it has reaped it, and a request queued behind it must not be
 * dropped. So two helpers may find one stale lock at once. Each moves it
 * aside under a name of its own (rename is atomic: one of them gets it) and
 * judges what it moved again: it removes it only if it is still stale (its
 * holder gone, or older than a helper runs). Its ino alone would not tell:
 * Linux gives a freed inode's number to the next file at once, so the
 * other's new lock can bear the stale one's. A taker that moved a held lock
 * (the other's new one) puts it back (link: the same file, so its holder
 * still lets it go) and waits for it. That holds for two takers, the most
 * the socket starts; a third (root by hand) could slip in while the lock is
 * moved aside. Then the put-back is refused for the taker, but the third and
 * the original holder both hold until the holder lets go. Only root can be
 * such a third: the lock's folder is root's.
 */

const NO_FOLLOW = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
const PID = /^(\d{1,10})\n$/;
/** What a lock file holds at most: a pid and a line break. */
const LOCK_MAX_BYTES = 16;
const POLL_MS = 100;

export interface LockOptions {
  /** How long to wait for another holder; then it throws. */
  waitMs: number;
  /** A lock older than this is left behind: its holder ran past the most it may. */
  staleMs: number;
  pollMs?: number;
  /** What the lock is, in an error; the port book's when not said. */
  what?: string;
  /** What it fails with when another holds the lock to the end of the wait. */
  busy?: () => Error;
  /** Told when it took over a lock left behind: its holder never came to the end of its work. */
  onLeftBehind?: () => void;
  /** For tests: runs after a lock is judged stale, before it is moved aside. */
  beforeTakeover?: () => Promise<void>;
  /** For tests: runs after the moved lock is judged held, before it is put back. */
  beforePutBack?: () => Promise<void>;
}

const BOOK_LOCK = "The port book's lock";

/**
 * Windows, where only the tests run: a file that is being deleted is there
 * until its last handle is closed, and can neither be opened nor made anew.
 */
const beingDeleted = (code: string | undefined) => process.platform === "win32" && code === "EPERM";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Not allowed to signal it: there, under another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the lock at `file` is gone, left behind, or held. */
async function stateOf(file: string, staleMs: number, what: string): Promise<"gone" | "stale" | "held"> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "gone";
    if (beingDeleted(code)) return "held";
    throw new Error(`${what} cannot be read (${code ?? "error"})`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${what} is not a plain file`);
    if (Date.now() - info.mtimeMs > staleMs) return "stale";
    const buffer = Buffer.alloc(LOCK_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const pid = PID.exec(buffer.subarray(0, bytesRead).toString("latin1"))?.[1];
    // Not written yet (its holder is between open and write): held, until it is old.
    if (!pid) return "held";
    return alive(Number(pid)) ? "held" : "stale";
  } finally {
    await handle.close();
  }
}

/**
 * Removes the lock at `file` if it is still stale. It is moved aside first,
 * so of two takers only one has it; a lock that is held after all (a
 * taker's new one) is put back as it was. Resolves to whether it removed it.
 */
async function takeOver(file: string, staleMs: number, what: string, beforePutBack?: () => Promise<void>): Promise<boolean> {
  const aside = `${file}.${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await rename(file, aside);
  } catch (err) {
    // The other taker moved it first.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`${what}, left behind, cannot be moved aside (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  // A judgment that fails is held: a live lock must not stay aside, and the
  // put-back is the safe way out.
  const held = (await stateOf(aside, staleMs, what).catch(() => "held" as const)) === "held";
  if (held) {
    // Not a stale lock: another taker's, taken since. Back, as the same file.
    await beforePutBack?.();
    try {
      await link(aside, file);
    } catch (err) {
      throw new Error(`${what} changed hands while it was taken over (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }
  await unlink(aside).catch(() => {});
  return !held;
}

/** Takes the lock at `file`, waiting for another holder up to `waitMs`. Resolves to what lets it go. */
export async function takeLock(file: string, o: LockOptions): Promise<() => Promise<void>> {
  const until = Date.now() + o.waitMs;
  const what = o.what ?? BOOK_LOCK;
  for (;;) {
    let handle;
    try {
      handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (beingDeleted(code) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, o.pollMs ?? POLL_MS));
        continue;
      }
      if (code !== "EEXIST") throw new Error(`${what} cannot be taken (${code ?? "error"})`);
      const state = await stateOf(file, o.staleMs, what);
      if (state === "stale") {
        await o.beforeTakeover?.();
        if (await takeOver(file, o.staleMs, what, o.beforePutBack)) o.onLeftBehind?.();
        continue;
      }
      if (state === "gone") continue;
      if (Date.now() >= until) {
        throw o.busy?.() ?? new Error("Another request to the CloudNet helper is changing its port book: try again in a minute");
      }
      await new Promise((resolve) => setTimeout(resolve, o.pollMs ?? POLL_MS));
      continue;
    }
    let mine: { ino: number; dev: number };
    try {
      await handle.writeFile(`${process.pid}\n`);
      const info = await handle.stat();
      mine = { ino: info.ino, dev: info.dev };
    } catch (err) {
      await handle.close();
      await unlink(file).catch(() => {});
      throw new Error(`${what} cannot be written (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    }
    await handle.close();
    return async () => {
      // Only its own: a holder that ran too long may have lost it to another.
      // Compared by a handle's stat, as it was taken: a path's stat has no
      // device on Windows (dev 0), so its lock would never be let go there.
      let held;
      try {
        held = await open(file, constants.O_RDONLY | NO_FOLLOW);
      } catch {
        return; // gone already
      }
      let same = false;
      try {
        const info = await held.stat();
        same = info.ino === mine.ino && info.dev === mine.dev;
      } finally {
        await held.close();
      }
      if (same) await unlink(file).catch(() => {});
    };
  }
}
