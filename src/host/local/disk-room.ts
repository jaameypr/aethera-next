import { statfs } from "node:fs/promises";
import { HostError } from "../errors";
import { receiveMargin } from "../limits";

/**
 * Whether a disk has room for what is to be written to it, with a margin
 * left free besides. Used by the host and by the backup worker, which is
 * built from this code: nothing here loads more than the file system.
 */

const MIB = 1024 * 1024;

/** Bytes free on the disk a directory is on. */
export async function diskFree(dir: string): Promise<number> {
  const fs = await statfs(dir);
  return Number(fs.bavail) * Number(fs.bsize);
}

/**
 * Refuses `size` bytes that would not fit into `dir` with their margin (an
 * archive by default). `what` says in the refusal where they would go.
 */
export async function assertRoomFor(
  dir: string,
  size: number,
  what = "in the backup folder for this archive",
  freeBytes: (dir: string) => Promise<number> = diskFree,
): Promise<void> {
  const free = await freeBytes(dir);
  const needed = size + receiveMargin(size);
  if (needed > free) {
    throw new HostError(
      "REFUSED",
      `Not enough free space ${what}: ${Math.ceil(needed / MIB)} MiB needed ` +
        `(with room to spare), ${Math.floor(free / MIB)} MiB free`,
    );
  }
}
