import "server-only";

import { createHash } from "node:crypto";
import { once } from "node:events";
import tar from "tar-stream";
import { folderDigester, type FolderDigest } from "@/host/rules/folder-digest";
import { tarFraming } from "@/host/rules/tar-framing";

/**
 * What passes through the panel on its way from a move's source to its
 * target, read as it passes. A target says what it got (its listing, an
 * archive's checksum); the panel does not take that on its word alone, but
 * holds what passed through it against what the source said it has: a
 * server's folder against the source's listing (by the same rule a host
 * lists a folder by, rules/folder-digest), an archive against the source's
 * checksum.
 *
 * Nothing is held whole: each chunk is read and handed on as the target
 * reads, and no faster.
 */

/** An archive as a checksum says it: its size and the SHA-256 (hex) of its bytes. */
export interface ArchiveSum {
  size: number;
  sha256: string;
}

export interface Passing<T> {
  /** For the target: what the source sends, as it is. */
  stream: ReadableStream<Uint8Array>;
  /** What passed, once all of it did; null before, and when it could not be read (`failure`). */
  seen(): T | null;
  /** Why what passed could not be read; null while it could. */
  failure(): string | null;
  /** Lets go of the source, whether or not the target read from the stream. */
  stop(): Promise<void>;
}

/** How what passes is read: chunk by chunk, then what it came to. */
interface Reading<T> {
  write(chunk: Uint8Array): Promise<void>;
  end(): Promise<T>;
  stop(): void;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function passing<T>(source: ReadableStream<Uint8Array>, reading: Reading<T>): Passing<T> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let seen: T | null = null;
  let failure: string | null = null;
  let stopped = false;

  const letGo = async (reason?: unknown) => {
    reading.stop();
    await (reader ? reader.cancel(reason) : source.cancel(reason)).catch(() => {});
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= source.getReader();
        const { done, value } = await reader.read();
        if (stopped) return controller.close();
        try {
          if (done) {
            seen = await reading.end();
            return controller.close();
          }
          await reading.write(value);
        } catch (err) {
          // Not what a source sends: nothing more of it goes on to the target.
          failure = `What the source sent is not a tar of a server's folder: ${messageOf(err)}`;
          controller.error(new Error(failure));
          await letGo();
          return;
        }
        controller.enqueue(value);
      },
      cancel: (reason) => letGo(reason),
    },
    // Nothing is read from the source before the target reads.
    { highWaterMark: 0 },
  );

  return {
    stream,
    seen: () => seen,
    failure: () => failure,
    stop: async () => {
      stopped = true;
      await letGo();
    },
  };
}

// ---------------------------------------------------------------------------
// A server's folder
// ---------------------------------------------------------------------------

/** An entry's name as segments: a folder's without the "/" tar-stream ends it with. */
function segmentsOf(name: unknown, isFolder = false): string[] {
  if (typeof name !== "string" || !name) throw new Error("An entry without a name");
  return (isFolder && name.endsWith("/") ? name.slice(0, -1) : name).split("/");
}

async function drained(entry: AsyncIterable<unknown>): Promise<void> {
  const data = entry[Symbol.asyncIterator]();
  while (!(await data.next()).done) {
    // a folder or a link has no data (the framing saw to that)
  }
}

/** Adds one entry of the tar to the listing, in the order it came; `onBytes` hears each file's bytes as they pass. */
async function take(
  digester: ReturnType<typeof folderDigester>,
  entry: tar.Entry,
  onBytes?: (bytes: number) => void,
): Promise<void> {
  const { header } = entry;
  switch (header.type) {
    case "directory":
      await drained(entry);
      digester.folder(segmentsOf(header.name, true));
      return;
    case "symlink":
      await drained(entry);
      if (typeof header.linkname !== "string") throw new Error("A link without a target");
      digester.link(segmentsOf(header.name), header.linkname);
      return;
    case "file": {
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of entry as AsyncIterable<Buffer>) {
        hash.update(chunk);
        size += chunk.length;
        heard(onBytes, chunk.length);
      }
      if (size !== header.size) throw new Error("A file that is not the size its header says");
      digester.file(segmentsOf(header.name), size, hash.digest("hex"));
      return;
    }
    default:
      throw new Error(`An entry of a kind a move does not send: ${String(header.type)}`);
  }
}

/** Tells `onBytes` how many bytes passed; its own trouble is not the copy's. */
function heard(onBytes: ((bytes: number) => void) | undefined, bytes: number): void {
  try {
    onBytes?.(bytes);
  } catch {
    // the listener's trouble
  }
}

function folderReading(onBytes?: (bytes: number) => void): Reading<FolderDigest> {
  const digester = folderDigester();
  // As the target reads it: each header checked before the tar reader sees
  // it (no long header larger than a name can be is ever held).
  const framing = tarFraming();
  const extract = tar.extract();
  const entries = extract[Symbol.asyncIterator]();
  framing.on("error", (err) => extract.destroy(err));
  framing.pipe(extract);

  let failed: unknown = null;
  const read = (async () => {
    for await (const entry of { [Symbol.asyncIterator]: () => entries }) await take(digester, entry, onBytes);
  })();
  read.catch((err) => (failed ??= err));

  return {
    async write(chunk) {
      if (failed) throw failed;
      if (framing.write(chunk)) return;
      // As far as the tar reader is behind: no more is taken from the source meanwhile.
      const stop = new AbortController();
      try {
        await Promise.race([once(framing, "drain", { signal: stop.signal }), read]);
      } finally {
        stop.abort();
      }
      if (failed) throw failed;
    },
    async end() {
      if (failed) throw failed;
      framing.end();
      await read;
      return digester.end();
    },
    stop() {
      framing.destroy();
      extract.destroy();
    },
  };
}

/**
 * A server's folder (a tar of sendServer) on its way: what passed comes to
 * the source's listing, by the same rule, when it is what the source listed.
 * `onBytes` hears the bytes of its files as they pass (what the listing's
 * `bytes` counts; not the tar's own headers).
 */
export function passFolder(
  source: ReadableStream<Uint8Array>,
  onBytes?: (bytes: number) => void,
): Passing<FolderDigest> {
  return passing(source, folderReading(onBytes));
}

// ---------------------------------------------------------------------------
// An archive
// ---------------------------------------------------------------------------

/** A backup archive on its way: its size and checksum as it passed; `onBytes` hears its bytes as they pass. */
export function passArchive(
  source: ReadableStream<Uint8Array>,
  onBytes?: (bytes: number) => void,
): Passing<ArchiveSum> {
  const hash = createHash("sha256");
  let size = 0;
  return passing(source, {
    async write(chunk) {
      hash.update(chunk);
      size += chunk.byteLength;
      heard(onBytes, chunk.byteLength);
    },
    async end() {
      return { size, sha256: hash.digest("hex") };
    },
    stop() {},
  });
}

/** Whether an archive is the one a checksum says (null, as nothing passed whole, is not). */
export function sameArchive(got: ArchiveSum | null, want: ArchiveSum): boolean {
  return !!got && got.size === want.size && got.sha256 === want.sha256;
}

/**
 * What the copy of a backup archive must be: the source's sum, which must
 * be the checksum written down when the backup was made, when there is one
 * (older backups have none). Null when the source's archive is not the one
 * that was made: then nothing is copied.
 */
export function archiveToCopy(source: ArchiveSum, stored: string | null | undefined): ArchiveSum | null {
  if (stored && source.sha256 !== stored) return null;
  return source;
}
