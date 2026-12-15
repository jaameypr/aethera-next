import { chmod, lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Gives the folders in `dir`, and `dir`, back to their own user to write to;
 * links are left as they are. What goes meanwhile is gone: a removal that
 * failed at one of them may still be at work on the others.
 */
async function openUp(dir: string): Promise<void> {
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return;
  // One that is not this user's stays as it is: then the removal says so.
  await chmod(dir, 0o700).catch(() => {});
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await openUp(path.join(dir, entry.name));
  }
}

/** Removes `file`, a folder with all in it: also folders that were made without their write bit. */
export async function removeTree(file: string): Promise<void> {
  const remove = () => rm(file, { recursive: true, force: true });
  try {
    await remove();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw err;
    await openUp(file);
    await remove();
  }
}
