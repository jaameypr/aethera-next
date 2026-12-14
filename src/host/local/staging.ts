import path from "node:path";
import { appendFile, lstat, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { HostError, UploadOffsetError } from "../errors";
import { sizeText } from "../rules/sizes";

/**
 * Files that arrive in pieces (chunked uploads), in a folder of the host's
 * own (never a server's folder).
 */

export { UploadOffsetError };

/**
 * Adds a piece to `file` at `offset`: offset 0 starts the file anew, any other
 * offset must be the size the file has. Says the size after the piece. A piece
 * for another place is refused with an UploadOffsetError that tells the size.
 * An upload that would grow beyond `max` is refused (TOO_LARGE) and what had
 * arrived of it removed. A piece after the first for an upload that is not
 * there is refused (NOT_FOUND).
 */
export function appendAt(file: string, offset: number, data: Uint8Array, max: number): Promise<number> {
  // Pieces for one file run one after the other, so two that arrive together
  // cannot both see the same size; the second is told the new one.
  const key = path.resolve(file);
  const run = (queues.get(key) ?? Promise.resolve()).then(() => appendNow(file, offset, data, max));
  const tail = run.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

/** The files with a piece being added or waiting (for tests: empty when idle). */
const queues = new Map<string, Promise<void>>();
export function openAppendQueues(): number {
  return queues.size;
}

async function appendNow(file: string, offset: number, data: Uint8Array, max: number): Promise<number> {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new HostError("INVALID_NAME", "Not a place in an upload");
  }

  if (offset === 0) {
    if (data.byteLength > max) throw tooLarge(max);
    await writeFile(file, data);
    return data.byteLength;
  }

  const size = await stat(file).then(
    (s) => s.size,
    () => null,
  );
  if (size === null) throw new HostError("NOT_FOUND", "The upload has not been started");
  if (offset !== size) throw new UploadOffsetError(size);
  if (size + data.byteLength > max) {
    await unlink(file).catch(() => {});
    throw tooLarge(max);
  }
  await appendFile(file, data);
  return size + data.byteLength;
}

/** A user an upload belongs to, as part of a file name: a plain id. */
const OWNER = /^[a-z0-9]{1,64}$/i;

export function assertUploadOwner(owner: unknown): string {
  if (typeof owner !== "string" || !OWNER.test(owner)) {
    throw new HostError("INVALID_NAME", "Not a user an upload can belong to");
  }
  return owner;
}

/** The refusal of an upload above `max` bytes, which names the limit as a size. */
export function tooLarge(max: number): HostError {
  return new HostError("TOO_LARGE", `An upload may be at most ${sizeText(max)}`, { limit: max });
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
