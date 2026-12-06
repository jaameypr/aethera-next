import "server-only";

import { createHash } from "node:crypto";
import { HostError } from "@/host/errors";
import { b64url, sha256 } from "@/host/protocol/codec";
import { PIECE_BYTES } from "@/host/protocol/messages";
import {
  closeTransfer,
  forgetBulk,
  MAX_PIECES,
  openDownload,
  openUpload,
  transferCount,
  type PieceMeta,
  type ServedPiece,
} from "./bulk";
import { GatewayError } from "./limits";

/**
 * Files between the panel and a node (design 6.4, spike "tunnel"): in pieces
 * of at most PIECE_BYTES, one request each, every piece with its SHA-256,
 * the last with the length and SHA-256 of the whole. Pieces go in order. A
 * piece asked for or sent again (its answer was lost when the connection
 * broke) is given again or acknowledged, and never used twice, so a cut
 * costs one piece and never corrupts the whole.
 *
 * The runner starts every request: it fetches what the panel sends
 * (`sendToNode`) and pushes what it sends (`receiveFromNode`). Both are
 * streams on the panel's side, so a server's file can go from one node
 * through the panel to the browser, or from the panel's store to a node,
 * without being held whole; a move (stage 6) pipes one into the other.
 */

/** Open transfers of one node at most; each holds a piece or two in memory. */
export const TRANSFERS_PER_NODE = 8;

export const transferTiming = {
  /** How long a piece waits for the reader to take the one before; then it is asked for again (429). */
  roomWaitMs: 30_000,
};

function makeRoom(nodeId: string): void {
  if (transferCount(nodeId) >= TRANSFERS_PER_NODE) {
    throw new HostError("REFUSED", "The node has too many transfers at once; try again shortly");
  }
}

/** One call after the other: a piece sent again waits for the first to be done with. */
function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const run = chain.then(work, work);
    chain = run.catch(() => {});
    return run;
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Nobody has to wait for it: a failure is also told to the reader.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Panel → node
// ---------------------------------------------------------------------------

/** Bytes or a stream, handed out in pieces in order; the one handed out last is kept for a repeat. */
class PieceSource {
  private at = -1;
  private current: ServedPiece | null = null;
  private readonly hash = createHash("sha256");
  private total = 0;
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private done = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | null;

  constructor(source: Uint8Array | ReadableStream<Uint8Array>) {
    if (source instanceof Uint8Array) {
      if (source.byteLength) this.chunks.push(source);
      this.buffered = source.byteLength;
      this.done = true;
      this.reader = null;
    } else {
      this.reader = source.getReader();
    }
  }

  async piece(index: number): Promise<ServedPiece> {
    if (index === this.at && this.current) return this.current;
    if (index !== this.at + 1 || this.current?.last) throw new GatewayError(409, "Not the next piece");
    while (this.buffered < PIECE_BYTES && !this.done) await this.readChunk();
    const bytes = this.take(PIECE_BYTES);
    // Whether this is the last: something more must be there, or the end.
    while (this.buffered === 0 && !this.done) await this.readChunk();
    const last = this.buffered === 0;
    this.hash.update(bytes);
    this.total += bytes.byteLength;
    this.current = last
      ? { bytes, last: true, totalBytes: this.total, totalSha256: b64url(this.hash.digest()) }
      : { bytes };
    this.at = index;
    return this.current;
  }

  cancel(): void {
    this.chunks = [];
    this.buffered = 0;
    if (this.reader && !this.done) void this.reader.cancel().catch(() => {});
    this.done = true;
  }

  private async readChunk(): Promise<void> {
    const { done, value } = await this.reader!.read();
    if (done) {
      this.done = true;
      return;
    }
    if (value && value.byteLength) {
      this.chunks.push(value);
      this.buffered += value.byteLength;
    }
  }

  private take(max: number): Uint8Array {
    const size = Math.min(max, this.buffered);
    if (this.chunks.length && this.chunks[0].byteLength >= size) {
      const first = this.chunks[0];
      const bytes = first.subarray(0, size);
      if (first.byteLength === size) this.chunks.shift();
      else this.chunks[0] = first.subarray(size);
      this.buffered -= size;
      return bytes;
    }
    const out = new Uint8Array(size);
    let at = 0;
    while (at < size) {
      const chunk = this.chunks[0];
      const part = Math.min(chunk.byteLength, size - at);
      out.set(chunk.subarray(0, part), at);
      at += part;
      if (part === chunk.byteLength) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(part);
    }
    this.buffered -= size;
    return out;
  }
}

export interface OutgoingTransfer {
  /** What the node's order names; the node fetches pieces 0, 1, … of it. */
  id: string;
  /** Bytes in all, where the panel knows it before sending. */
  size: number | null;
  /** Ends it: the node finds nothing more, the source is let go of. */
  close(): void;
}

/**
 * Something for a node to fetch in pieces, until the last (which carries
 * the totals). Closed by the caller once the node's order is done, or when
 * no piece was asked for in ten minutes.
 */
export function sendToNode(nodeId: string, source: Uint8Array | ReadableStream<Uint8Array>): OutgoingTransfer {
  makeRoom(nodeId);
  const pieces = new PieceSource(source);
  const turn = oneAtATime();
  const id: string = openDownload(nodeId, {
    pieces: MAX_PIECES,
    piece: (index) =>
      turn(async () => {
        try {
          return await pieces.piece(index);
        } catch (err) {
          // The source itself failed: nothing more of it will come.
          if (!(err instanceof GatewayError)) closeTransfer(id);
          throw err;
        }
      }),
    onClose: () => pieces.cancel(),
  });
  return {
    id,
    size: source instanceof Uint8Array ? source.byteLength : null,
    close: () => closeTransfer(id),
  };
}

// ---------------------------------------------------------------------------
// Node → panel
// ---------------------------------------------------------------------------

export interface IncomingTransfer {
  /** What the node's order names; the node puts pieces 0, 1, … of it. */
  id: string;
  /** What arrived, in order, as it is checked. Ends after the last piece's totals held. */
  stream: ReadableStream<Uint8Array>;
  /** The first piece arrived; with the size the node said, if it said one. */
  started: Promise<{ size: number | null }>;
  /** All of it arrived, and the totals held. */
  complete: Promise<{ bytes: number; sha256: string }>;
  /** Ends it with an error the reader is given (the node's order failed). */
  fail(err: Error): void;
  /** Ends it; the node's next piece finds nothing. */
  close(): void;
}

/**
 * Something a node is to send, in pieces in order, at most `maxBytes` (or
 * the size its first piece names). A piece is let in only once the reader
 * took the one before (it waits up to `transferTiming.roomWaitMs`, unread,
 * then it is asked for again: 429), so no more than about two pieces are
 * held.
 */
export function receiveFromNode(nodeId: string, options: { maxBytes: number }): IncomingTransfer {
  makeRoom(nodeId);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const waiter of [...waiters]) waiter();
  };
  let state: "open" | "done" | "failed" = "open";
  let next = 0;
  let received = 0;
  let declared: number | null = null;
  let lastHash: string | null = null;
  const hash = createHash("sha256");
  const started = deferred<{ size: number | null }>();
  const complete = deferred<{ bytes: number; sha256: string }>();

  function fail(err: Error): void {
    if (state !== "open") return;
    state = "failed";
    controller.error(err);
    started.reject(err);
    complete.reject(err);
    closeTransfer(id);
    wake();
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      pull() {
        wake();
      },
      cancel() {
        if (state === "open") {
          state = "failed";
          const err = new Error("The transfer was ended by its reader");
          started.reject(err);
          complete.reject(err);
        }
        closeTransfer(id);
        wake();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: PIECE_BYTES }),
  );

  const room = () => state !== "open" || (controller.desiredSize ?? 0) > 0;
  async function waitForRoom(): Promise<boolean> {
    const until = Date.now() + transferTiming.roomWaitMs;
    while (!room()) {
      const left = until - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        waiters.add(done);
      });
    }
    return true;
  }

  const tooLarge = () =>
    new HostError("TOO_LARGE", `The node sends more than ${options.maxBytes} bytes, which is more than a transfer may hold`);

  // One piece on its way at a time, let in before a byte of it is read.
  let onItsWay = false;
  const id: string = openUpload(nodeId, {
    pieces: MAX_PIECES,
    admit: async (index: number) => {
      const again = index === next - 1 && state !== "failed";
      if (state !== "open" && !again) throw new GatewayError(404, "No such transfer");
      if (index !== next && !again) throw new GatewayError(409, "Not the next piece");
      if (onItsWay) throw new GatewayError(429, "A piece of this transfer is on its way; send it again shortly");
      onItsWay = true;
      try {
        if (!again && !(await waitForRoom())) {
          throw new GatewayError(429, "The reader is busy; send the piece again shortly");
        }
      } catch (err) {
        onItsWay = false;
        throw err;
      }
      return () => {
        onItsWay = false;
      };
    },
    onPiece: async (index: number, bytes: Uint8Array, meta: PieceMeta) => {
      const pieceHash = b64url(sha256(bytes));
      // Sent again, its answer lost: it was taken.
      if (index === next - 1 && pieceHash === lastHash && state !== "failed") return;
      if (state !== "open") throw new GatewayError(404, "No such transfer");
      if (index !== next) throw new GatewayError(409, "Not the next piece");

      if (index === 0 && meta.size !== undefined) {
        if (meta.size > options.maxBytes) {
          fail(tooLarge());
          throw new GatewayError(413, "More than a transfer may hold");
        }
        declared = meta.size;
      }
      if (received + bytes.byteLength > (declared ?? options.maxBytes)) {
        fail(declared !== null ? new Error("The node sends more than it said it would") : tooLarge());
        throw new GatewayError(413, "More than this transfer may hold");
      }

      hash.update(bytes);
      received += bytes.byteLength;
      let total: string | null = null;
      if (meta.last) {
        total = b64url(hash.digest());
        if (meta.totalBytes !== received || meta.totalSha256 !== total || (declared !== null && declared !== received)) {
          fail(new Error("What arrived does not match what the node sent"));
          throw new GatewayError(400, "The whole does not match its checksum");
        }
      }
      if (bytes.byteLength) controller.enqueue(bytes);
      lastHash = pieceHash;
      next = index + 1;
      if (index === 0) started.resolve({ size: declared });
      if (total !== null) {
        state = "done";
        controller.close();
        complete.resolve({ bytes: received, sha256: total });
      }
    },
    onClose: () => fail(new Error("The transfer was ended")),
  });

  return {
    id,
    stream,
    started: started.promise,
    complete: complete.promise,
    fail,
    close: () => closeTransfer(id),
  };
}

/** Every transfer gone, as after a restart of the panel (tests). */
export function forgetTransfers(): void {
  forgetBulk();
}
