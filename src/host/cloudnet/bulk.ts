import { randomBytes } from "node:crypto";
import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { errorCode, HostError } from "../errors";
import { receiveMargin } from "../limits";
import { bulkDownloadMax, TEMPLATE_UPLOAD_MAX_BYTES, type BulkDownload, type BulkUpload } from "../protocol/cloudnet";
import { sizeText } from "../rules/sizes";
import type { RunnerTransfers } from "../runner/transfer";
import { disk } from "./metrics";
import { unreachable, type RestRelay } from "./rest";

/**
 * The files of templates, as bytes between the panel and CloudNet's REST
 * API (cloudnet.restUpload, cloudnet.restDownload).
 *
 * CloudNet answers every REST call of a node on one thread, closes a
 * connection that is idle for 30 s, and takes a body of 5 MiB at most, which
 * it holds in its 128 MiB of memory. So:
 *
 * - What goes either way is kept on this node first, in a folder of the
 *   runner's own: CloudNet never waits for the line to the panel, and a file
 *   the panel did not send whole is never written to a template.
 * - One transfer at a time talks to CloudNet, within a fixed time, the wait
 *   for its turn included. The relay's small calls go between its requests.
 * - A large file is written as `file/create` with its first part and
 *   `file/append` with each after it, and its size is looked at in the end.
 *   The panel cannot ask for an append. CloudNet cannot rename a file, so a
 *   service that starts meanwhile gets the part that is there.
 *
 * Memory: one part, and the pieces of the transfer. Disk: never below the
 * room that stays free (receiveMargin), here and for CloudNet.
 */

/** A part of a file, one request to CloudNet: well under the body it takes. */
export const BULK_PART_BYTES = 2 * 1024 * 1024;
/**
 * The most a download may take until its first byte goes to the panel: its
 * turn, CloudNet packing a zip, and fetching it. The panel gives up on a
 * transfer nothing came of for two minutes.
 */
export const BULK_DOWNLOAD_MAX_MS = 100_000;
/** The most writing a file to CloudNet may take, its turn included. */
export const BULK_UPLOAD_MAX_MS = 10 * 60_000;
/** Removing a file CloudNet did not take whole. */
const CLEAN_UP_MAX_MS = 15_000;
/** Bulk orders at once, the waiting ones included. */
export const BULK_ORDERS_MAX = 8;
/** How much is written between two looks at the free space. */
const ROOM_EVERY_BYTES = 64 * 1024 * 1024;
/** CloudNet's answer about one file, at most. */
const FILE_INFO_MAX_BYTES = 64 * 1024;

/** What came so far: in memory while it is small, else in a file of its own, which is gone with close(). */
class Spool {
  size = 0;
  private held: Uint8Array[] | null = [];
  private file: FileHandle | null = null;

  constructor(
    private readonly name: string,
    private readonly roomFor: (bytes: number) => Promise<void>,
  ) {}

  async write(chunk: Uint8Array): Promise<void> {
    if (this.held) {
      if (this.size + chunk.byteLength <= BULK_PART_BYTES) {
        this.held.push(chunk);
        this.size += chunk.byteLength;
        return;
      }
      await this.roomFor(this.size + chunk.byteLength);
      this.file = await open(this.name, "wx+", 0o600);
      const held = this.held;
      this.held = null;
      this.size = 0;
      for (const one of held) await this.append(one);
    }
    await this.append(chunk);
  }

  private async append(chunk: Uint8Array): Promise<void> {
    const before = Math.floor(this.size / ROOM_EVERY_BYTES);
    if (Math.floor((this.size + chunk.byteLength) / ROOM_EVERY_BYTES) > before) await this.roomFor(ROOM_EVERY_BYTES);
    await this.file!.writeFile(chunk);
    this.size += chunk.byteLength;
  }

  /** The bytes from `at` on, at most `max`. */
  async read(at: number, max: number): Promise<Uint8Array<ArrayBuffer>> {
    const want = Math.max(0, Math.min(max, this.size - at));
    const out = new Uint8Array(want);
    if (this.held) {
      out.set(Buffer.concat(this.held).subarray(at, at + want));
      return out;
    }
    for (let got = 0; got < want; ) {
      const { bytesRead } = await this.file!.read(out, got, want - got, at + got);
      if (bytesRead === 0) throw new Error("What was kept for this transfer is shorter than it was");
      got += bytesRead;
    }
    return out;
  }

  stream(): ReadableStream<Uint8Array> {
    let at = 0;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          const part = await this.read(at, BULK_PART_BYTES);
          at += part.byteLength;
          if (part.byteLength) controller.enqueue(part);
          if (at >= this.size) controller.close();
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
  }

  async close(): Promise<void> {
    this.held = null;
    await this.file?.close().catch(() => {});
    await rm(this.name, { force: true }).catch(() => {});
  }
}

/** Every chunk of `stream`, one after the other; the stream is let go of when `take` fails. */
async function eachChunk(stream: ReadableStream<Uint8Array>, take: (chunk: Uint8Array) => Promise<void>): Promise<void> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      await take(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}

export class CloudnetBulk {
  private readonly relay: Pick<RestRelay, "bytes">;
  private readonly transfers: Pick<RunnerTransfers, "receive" | "send">;
  private readonly folder: string;
  private readonly cloudnetDir: string;
  private readonly stop: AbortSignal | undefined;
  private readonly free: (dir: string) => Promise<number>;
  private readonly downloadMaxMs: number;
  private readonly uploadMaxMs: number;
  private orders = 0;
  private turn: Promise<void> = Promise.resolve();

  constructor(o: {
    relay: Pick<RestRelay, "bytes">;
    transfers: Pick<RunnerTransfers, "receive" | "send">;
    /** A folder of the runner's own; emptied by clear(). */
    folder: string;
    cloudnetDir: string;
    /** Once the runner stops, every transfer does. */
    signal?: AbortSignal;
    /** For tests: the free bytes of the disk a folder is on. */
    free?: (dir: string) => Promise<number>;
    downloadMaxMs?: number;
    uploadMaxMs?: number;
  }) {
    this.relay = o.relay;
    this.transfers = o.transfers;
    this.folder = o.folder;
    this.cloudnetDir = o.cloudnetDir;
    this.stop = o.signal;
    this.free = o.free ?? (async (dir) => (await disk(dir)).free);
    this.downloadMaxMs = o.downloadMaxMs ?? BULK_DOWNLOAD_MAX_MS;
    this.uploadMaxMs = o.uploadMaxMs ?? BULK_UPLOAD_MAX_MS;
  }

  /** An empty folder: what a runner that stopped in the middle left is gone. */
  async clear(): Promise<void> {
    await rm(this.folder, { recursive: true, force: true });
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
  }

  /** A file of the panel's, written to a template whole, or not left there. */
  async upload(call: BulkUpload): Promise<void> {
    await this.kept(async (spool) => {
      const from = this.transfers.receive(call.transfer, { maxBytes: TEMPLATE_UPLOAD_MAX_BYTES, size: call.size });
      try {
        if (call.size > BULK_PART_BYTES) await this.roomOn(this.folder, call.size);
        await eachChunk(from.stream, (chunk) => spool.write(chunk));
        await from.done;
      } catch (err) {
        from.abort();
        throw err;
      }
      await this.alone(this.uploadMaxMs, async (signal) => {
        await this.roomOn(this.cloudnetDir, spool.size);
        await this.writeFile(call, spool, signal);
      });
    });
  }

  /** What CloudNet answers `call` with, sent to the panel. */
  async download(call: BulkDownload): Promise<void> {
    const max = bulkDownloadMax(call.path);
    await this.kept(async (spool) => {
      await this.alone(this.downloadMaxMs, async (signal) => {
        const res = await this.relay.bytes({ method: "GET", path: call.path, query: call.query, signal });
        if (res.status !== 200) throw await refused(res);
        if (!res.body) return;
        const tooLarge = () => new HostError("TOO_LARGE", `It is larger than ${sizeText(max)}, which is more than is fetched from a template`);
        await eachChunk(asCloudnets(res.body), async (chunk) => {
          if (spool.size + chunk.byteLength > max) throw tooLarge();
          await spool.write(chunk);
        });
      });
      await this.transfers.send(call.transfer, spool.stream(), { maxBytes: max, size: spool.size });
    });
  }

  private async writeFile(call: BulkUpload, spool: Spool, signal: AbortSignal): Promise<void> {
    const append = call.path.replace(/\/create$/, "/append");
    for (let at = 0; at === 0 || at < spool.size; at += BULK_PART_BYTES) {
      try {
        const body = await spool.read(at, BULK_PART_BYTES);
        const res = await this.relay.bytes({ method: "POST", path: at === 0 ? call.path : append, query: call.query, body, signal });
        if (res.status < 200 || res.status > 299) throw await refused(res);
        await res.body?.cancel().catch(() => {});
      } catch (err) {
        if (at === 0) throw err;
        throw await this.cutOff(call, err);
      }
    }
    if (spool.size <= BULK_PART_BYTES) return;
    const there = await this.sizeThere(call, signal);
    if (there !== null && there !== spool.size) {
      throw await this.cutOff(call, new Error(`${there} bytes of ${spool.size} are there, so something else wrote to it as well`));
    }
  }

  /**
   * The size CloudNet says the file has: -1 where there is none, null when it
   * does not say. Every part was taken then, so that alone fails nothing.
   */
  private async sizeThere(call: BulkUpload, signal: AbortSignal): Promise<number | null> {
    try {
      const res = await this.relay.bytes({ method: "GET", path: call.path.replace(/\/create$/, "/info"), query: call.query, signal });
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel().catch(() => {});
        return res.status === 404 ? -1 : null;
      }
      const parts: Uint8Array[] = [];
      let bytes = 0;
      await eachChunk(res.body, async (chunk) => {
        if ((bytes += chunk.byteLength) > FILE_INFO_MAX_BYTES) throw new Error("Not the answer about one file");
        parts.push(chunk);
      });
      const { size } = JSON.parse(Buffer.concat(parts).toString("utf-8")) as { size?: unknown };
      return typeof size === "number" ? size : null;
    } catch {
      return null;
    }
  }

  /** Part of a file is in the template: it goes again, as a service would start with it. */
  private async cutOff(call: BulkUpload, err: unknown): Promise<HostError> {
    const why = err instanceof Error ? err.message : String(err);
    try {
      const res = await this.relay.bytes({
        method: "DELETE",
        path: call.path.replace(/\/create$/, ""),
        query: call.query,
        signal: AbortSignal.timeout(CLEAN_UP_MAX_MS),
      });
      await res.body?.cancel().catch(() => {});
      if (res.status === 204 || res.status === 404) {
        return new HostError("FILE_CUT_OFF", `CloudNet stopped in the middle of writing the file, so the part it had was removed: ${why}`);
      }
    } catch {
      // Said below: the part may still be there.
    }
    return new HostError("FILE_CUT_OFF", `CloudNet stopped in the middle of writing the file, and the part it had may still be there: ${why}`);
  }

  /** `work` with a place to keep what goes through, gone afterwards however it ended. */
  private async kept(work: (spool: Spool) => Promise<void>): Promise<void> {
    if (this.orders >= BULK_ORDERS_MAX) throw new HostError("REFUSED", "The node has too many transfers at once; try again shortly");
    this.orders++;
    const spool = new Spool(path.join(this.folder, randomBytes(12).toString("hex")), (bytes) => this.roomOn(this.folder, bytes));
    try {
      await work(spool);
    } catch (err) {
      // The disk filled up between two looks at it.
      if (errorCode(err) === "ENOSPC") throw new HostError("NO_DISK_ROOM", "The node's disk is full");
      throw err;
    } finally {
      await spool.close();
      this.orders--;
    }
  }

  private async roomOn(dir: string, bytes: number): Promise<void> {
    const free = await this.free(dir);
    if (free < bytes + receiveMargin(bytes)) {
      throw new HostError("NO_DISK_ROOM", `The node's disk has no room for it: ${sizeText(Math.max(0, free))} are free, and some of that has to stay free`);
    }
  }

  /** `work` once no other transfer talks to CloudNet, all of it within `maxMs`. */
  private async alone(maxMs: number, work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const limit = AbortSignal.timeout(maxMs);
    const signal = this.stop ? AbortSignal.any([limit, this.stop]) : limit;
    const before = this.turn;
    let done!: () => void;
    this.turn = new Promise<void>((resolve) => (done = resolve));
    if (!(await settledBefore(before, signal))) {
      void before.then(done);
      throw new HostError("REFUSED", "Another transfer of this node is still under way; try again shortly");
    }
    try {
      await work(signal);
    } finally {
      done();
    }
  }
}

/** Whether `p` settled before `signal` was aborted. */
function settledBefore(p: Promise<void>, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const late = () => resolve(false);
    signal.addEventListener("abort", late, { once: true });
    void p.then(() => {
      signal.removeEventListener("abort", late);
      resolve(true);
    });
  });
}

/** What a status other than a success means; its body is not read. */
async function refused(res: Response): Promise<Error> {
  await res.body?.cancel().catch(() => {});
  if (res.status === 404) return new HostError("NOT_FOUND", "CloudNet does not have this template or file");
  return new Error(`CloudNet could not do it (HTTP ${res.status})`);
}

/** `body`, whose failure is CloudNet's: it closed the connection, or took too long. */
function asCloudnets(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          controller.error(unreachable(err));
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
}
