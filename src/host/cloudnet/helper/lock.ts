import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, open, rename, unlink } from "node:fs/promises";

/**
 * An exclusive lock for the root helper's port book: a file made with
 * O_CREAT|O_EXCL (mode 0600, in root's folder), holding its holder's pid.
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
 * removes it only if it is the lock it judged stale. A taker that moved the
 * other's new lock instead puts it back (link: the same file, so its holder
 * still lets it go) and waits for it. That holds for two takers, the most
 * the socket starts; a third (root by hand) could slip in while the lock is
 * moved aside, and then finds the put-back refused.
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
  /** For tests: runs after a lock is judged stale, before it is moved aside. */
  beforeTakeover?: () => Promise<void>;
}

/** A lock file as it was judged: by its handle's stat, as on Windows a path's has no device. */
interface Judged {
  state: "gone" | "stale" | "held";
  ino?: number;
  dev?: number;
}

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
async function stateOf(file: string, staleMs: number): Promise<Judged> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "gone" };
    throw new Error(`The port book's lock cannot be read (${code ?? "error"})`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("The port book's lock is not a plain file");
    const judged = (state: Judged["state"]): Judged => ({ state, ino: info.ino, dev: info.dev });
    if (Date.now() - info.mtimeMs > staleMs) return judged("stale");
    const buffer = Buffer.alloc(LOCK_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const pid = PID.exec(buffer.subarray(0, bytesRead).toString("latin1"))?.[1];
    // Not written yet (its holder is between open and write): held, until it is old.
    if (!pid) return judged("held");
    return judged(alive(Number(pid)) ? "held" : "stale");
  } finally {
    await handle.close();
  }
}

/** The ino and dev of the file at `file`, by a handle's stat (null when it is gone). */
async function identity(file: string): Promise<{ ino: number; dev: number } | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const info = await handle.stat();
    return { ino: info.ino, dev: info.dev };
  } finally {
    await handle.close();
  }
}

/**
 * Removes the lock at `file` if it is still the one `judged` stale. It is
 * moved aside first, so of two takers only one has it; a lock that turns
 * out to be another (a taker's new one) is put back as it was.
 */
async function takeOver(file: string, judged: Judged): Promise<void> {
  const aside = `${file}.${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await rename(file, aside);
  } catch (err) {
    // The other taker moved it first.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`A left-behind lock of the port book cannot be moved aside (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  const moved = await identity(aside);
  if (moved && (moved.ino !== judged.ino || moved.dev !== judged.dev)) {
    // Not the stale lock: another taker's, taken since. Back, as the same file.
    try {
      await link(aside, file);
    } catch (err) {
      throw new Error(`The port book's lock changed hands while it was taken over (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }
  await unlink(aside).catch(() => {});
}

/** Takes the lock at `file`, waiting for another holder up to `waitMs`. Resolves to what lets it go. */
export async function takeLock(file: string, o: LockOptions): Promise<() => Promise<void>> {
  const until = Date.now() + o.waitMs;
  for (;;) {
    let handle;
    try {
      handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw new Error(`The port book's lock cannot be taken (${code ?? "error"})`);
      const judged = await stateOf(file, o.staleMs);
      if (judged.state === "stale") {
        await o.beforeTakeover?.();
        await takeOver(file, judged);
        continue;
      }
      if (judged.state === "gone") continue;
      if (Date.now() >= until) {
        throw new Error("Another request to the CloudNet helper is changing its port book: try again in a minute");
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
      throw new Error(`The port book's lock cannot be written (${(err as NodeJS.ErrnoException).code ?? "error"})`);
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
