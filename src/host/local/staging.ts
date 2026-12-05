import path from "node:path";
import { appendFile, lstat, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { HostError } from "../errors";
import { uploadMaxBytes } from "../limits";

/**
 * Files that arrive in pieces (chunked uploads), in a folder of the host's
 * own (never a server's folder).
 */

/**
 * Adds piece `index` of an upload to `file`: piece 0 starts the file anew,
 * every other one is added to its end. An upload that would grow beyond
 * uploadMaxBytes() is refused (TOO_LARGE) and what had arrived of it removed.
 * A piece after the first for an upload that is not there is refused
 * (NOT_FOUND).
 */
export async function appendChunk(file: string, index: number, data: Uint8Array): Promise<void> {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new HostError("INVALID_NAME", "Not a piece of an upload");
  }
  const max = uploadMaxBytes();

  if (index === 0) {
    if (data.byteLength > max) throw tooLarge(max);
    await writeFile(file, data);
    return;
  }

  const size = await stat(file).then(
    (s) => s.size,
    () => null,
  );
  if (size === null) throw new HostError("NOT_FOUND", "The upload has not been started");
  if (size + data.byteLength > max) {
    await unlink(file).catch(() => {});
    throw tooLarge(max);
  }
  await appendFile(file, data);
}

/** A user an upload belongs to, as part of a file name: a plain id. */
const OWNER = /^[a-z0-9]{1,64}$/i;

export function assertUploadOwner(owner: unknown): string {
  if (typeof owner !== "string" || !OWNER.test(owner)) {
    throw new HostError("INVALID_NAME", "Not a user an upload can belong to");
  }
  return owner;
}

export function tooLarge(max: number): HostError {
  const gib = max / 1024 / 1024 / 1024;
  const limit = gib >= 1 ? `${Math.round(gib * 10) / 10} GiB` : `${max} bytes`;
  return new HostError("TOO_LARGE", `An upload may be at most ${limit}`);
}

/**
 * Removes the files in `dir` whose name `matches` and that were last written
 * more than `maxAgeMs` ago. Says how many it removed.
 */
export async function sweepOld(
  dir: string,
  matches: (name: string) => boolean,
  maxAgeMs: number,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  const before = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of names) {
    if (!matches(name)) continue;
    const file = path.join(dir, name);
    const seen = await lstat(file).catch(() => null);
    if (!seen || !seen.isFile() || seen.mtimeMs >= before) continue;
    await unlink(file).then(
      () => removed++,
      () => {},
    );
  }
  return removed;
}
