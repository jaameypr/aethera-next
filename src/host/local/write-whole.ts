import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

/**
 * So that a folder's entries (a rename, a new file) survive a power loss.
 * A system that cannot sync a folder (Windows) leaves it out.
 */
export async function syncFolder(dir: string): Promise<void> {
  let folder;
  try {
    folder = await open(dir, "r");
  } catch {
    return;
  }
  try {
    await folder.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR" && code !== "EBADF") throw err;
  } finally {
    await folder.close();
  }
}

/** A file that is not there yet (O_EXCL: never one that stands there, a link included), and no link followed. */
const NEW_FILE =
  process.platform === "win32" ? "wx" : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/**
 * A file of a folder, written whole or not at all and on disk before it
 * replaces the file before it: after a power loss the file holds one or the
 * other, never a name without its data. Private by default (0700 / 0600).
 * The file has exactly its mode, whatever the umask; a folder made here gets
 * what the umask leaves of its mode.
 *
 * The temporary file is always a new one this call made: whatever stands at
 * its name (one a failed write left, a link, a hard link, a pipe) is removed,
 * never opened, so no other file's bytes or mode are ever touched; one put
 * there again in between makes the write fail. It is removed on any failure.
 */
export async function writeWhole(
  dir: string,
  name: string,
  text: string,
  modes: { dir?: number; file?: number } = {},
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: modes.dir ?? 0o700 });
  const tmp = path.join(dir, `${name}.${process.pid}.tmp`);
  const mode = modes.file ?? 0o600;
  // unlink takes away the entry itself, never what a link points to.
  await unlink(tmp).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  const file = await open(tmp, NEW_FILE, mode);
  try {
    try {
      // open's mode is cut by the umask: set on the handle, before the rename.
      await file.chmod(mode);
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await replace(tmp, path.join(dir, name));
  } catch (err) {
    // No half-written file stays behind, where a reader of the folder (the router) would see it.
    await unlink(tmp).catch(() => {});
    throw err;
  }
  await syncFolder(dir);
}

/**
 * Windows refuses to replace a file while another process has it open (a
 * reader of the state, a virus scanner): tried again for up to two seconds,
 * after pauses of random length, so as not to keep meeting a reader that
 * comes back at a steady pace. Elsewhere such an error is a real one and is
 * not waited on.
 */
async function replace(from: string, to: string): Promise<void> {
  const until = Date.now() + 2000;
  for (;;) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const busy = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (process.platform !== "win32" || !busy || Date.now() > until) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1 + Math.floor(Math.random() * 20)));
    }
  }
}
