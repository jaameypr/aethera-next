import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { createGzip } from "node:zlib";
import { pipeline, Readable } from "node:stream";
import { HostError } from "../../errors";
import { receiveMargin, uploadMaxBytes } from "../../limits";
import { ProtocolError } from "../../protocol/check";
import {
  parseFileAt,
  parseFileDownload,
  parseFileRename,
  parseFileUpload,
  parseFileWrite,
  parseFolderAt,
  parseTemplateAt,
  type CloudnetFilesOrderType,
} from "../../protocol/cloudnet-files";
import { TRANSFER_MAX_BYTES } from "../../protocol/messages";
import type { OrderFn } from "../../runner/order-handler";
import type { RunnerTransfers } from "../../runner/transfer";
import type { FilesClient } from "./client";

/**
 * The orders for the files of a static service: the runner checks what the
 * panel named, hands the work to the files helper, and moves the bytes
 * between it and the panel. It never opens a file of a service itself.
 */

export type CloudnetFileOrder = Extract<CloudnetFilesOrderType, `cloudnet.files.${string}`>;

/** What `parse` makes of the panel's arguments; malformed ones are refused. */
export function checked<T>(parse: (value: unknown) => T, value: unknown): T {
  try {
    return parse(value);
  } catch (err) {
    if (err instanceof ProtocolError) throw new HostError("REFUSED", err.message);
    throw err;
  }
}

/** What an iteration gives, as the stream a transfer takes; ending it ends the iteration. */
export function webStream(source: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const pieces = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await pieces.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel() {
        await pieces.return?.();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
}

/** A stream of the web as an iteration; ended early, it lets go of the stream. */
export async function* iterate(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** `source` gzipped. An error of the source is the result's. Destroyed by whoever does not read it to its end. */
export function gzipped(source: AsyncIterable<Uint8Array>): Readable {
  // World files are compressed already: more effort makes them no smaller.
  return pipeline(Readable.from(source), createGzip({ level: 3 }), () => {});
}

/** Refuses what would not fit on the disk `dir` is on with room to spare. */
export async function assertRoom(dir: string, size: number, what: string, free?: number): Promise<void> {
  let left = free;
  if (left === undefined) {
    const fs = await statfs(dir);
    left = Number(fs.bavail) * Number(fs.bsize);
  }
  if (size + receiveMargin(size) > left) throw new HostError("NO_DISK_ROOM", `The node's disk has not enough free space ${what}`);
}

export function createFilesHandlers(d: {
  files: FilesClient;
  transfers: RunnerTransfers;
  cloudnetDir: string;
  /** Does a change to a service's files, or refuses it while its folder is being replaced (ServiceBackups.change). */
  change: <T>(service: string, work: () => Promise<T>) => Promise<T>;
}): Record<CloudnetFileOrder, OrderFn> {
  const { files, transfers, change } = d;
  return {
    "cloudnet.files.list": async (a) => {
      const { service, path } = checked(parseFolderAt, a);
      return files.list(service, path);
    },
    "cloudnet.files.read": async (a) => {
      const { service, path } = checked(parseFileAt, a);
      const bytes = await files.readText(service, path);
      let content: string;
      try {
        // Not the usual decoding, which replaces what is no text: saved, the file would be another one.
        content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new HostError("NOT_TEXT", "This file is no text");
      }
      if (content.includes("\0")) throw new HostError("NOT_TEXT", "This file is no text");
      return { content, version: createHash("sha256").update(bytes).digest("hex") };
    },
    "cloudnet.files.write": async (a) => {
      const { service, path, content, seen } = checked(parseFileWrite, a);
      const bytes = Buffer.from(content);
      const source = (async function* () {
        yield bytes;
      })();
      await change(service, () => files.write(service, path, source, seen));
      return { version: createHash("sha256").update(bytes).digest("hex") };
    },
    "cloudnet.files.mkdir": async (a) => {
      const { service, path } = checked(parseFileAt, a);
      await change(service, () => files.mkdir(service, path));
    },
    "cloudnet.files.rename": async (a) => {
      const { service, from, to } = checked(parseFileRename, a);
      await change(service, () => files.rename(service, from, to));
    },
    "cloudnet.files.remove": async (a) => {
      const { service, path } = checked(parseFileAt, a);
      await change(service, () => files.remove(service, path));
    },
    "cloudnet.files.upload": async (a) => {
      const { service, path, transfer, size } = checked(parseFileUpload, a);
      const maxBytes = uploadMaxBytes();
      await change(service, async () => {
        if (size !== undefined) {
          if (size > maxBytes) throw new HostError("TOO_LARGE", "The file is larger than an upload may be");
          await assertRoom(d.cloudnetDir, size, "for this file");
        }
        const { stream, done, abort } = transfers.receive(transfer, { maxBytes, ...(size !== undefined ? { size } : {}) });
        try {
          await files.write(service, path, iterate(stream));
          await done;
        } finally {
          abort();
        }
      });
    },
    "cloudnet.files.download": async (a) => {
      const { service, path, transfer } = checked(parseFileDownload, a);
      await transfers.sendOpened(transfer, () => opened(files, service, path), { maxBytes: TRANSFER_MAX_BYTES });
    },
    "cloudnet.files.links": async (a) => files.links(checked(parseTemplateAt, a)),
  };
}

/** What `path` names, as it is downloaded: a file as it is, a folder as a .tar.gz. */
async function opened(files: FilesClient, service: string, path: string[]) {
  if (path.length) {
    try {
      const { size, bytes, close } = await files.read(service, path);
      return { size, stream: webStream(bytes), close };
    } catch (err) {
      // A folder is no plain file either: whether it is one is the next question's to say.
      if (!(err instanceof HostError && err.code === "LINK_REFUSED")) throw err;
    }
  }
  const { bytes, close } = await files.pack(service, path, false);
  const zip = gzipped(bytes);
  return {
    stream: webStream(zip),
    close: () => {
      zip.destroy();
      close();
    },
  };
}
