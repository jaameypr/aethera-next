import { createHash } from "node:crypto";
import { HostError } from "../errors";
import { b64url, sha256 } from "../protocol/codec";
import {
  DECLARED_SIZE_HEADER,
  PIECE_BYTES,
  PIECE_HASH_HEADER,
  PIECE_LAST_HEADER,
  TOTAL_BYTES_HEADER,
  TOTAL_HASH_HEADER,
} from "../protocol/messages";
import { PieceReader } from "../protocol/pieces";
import { sizeText } from "../rules/sizes";
import { PanelClient, PanelError } from "./client";

/**
 * Files between this node and the panel, the runner's side (design 6.4,
 * spike "tunnel"; the panel's side is src/lib/nodes/transfer.ts). The runner
 * starts every request: it fetches what the panel sends and pushes what it
 * sends, a piece of at most PIECE_BYTES per request, in order, each checked
 * against its SHA-256 and the whole against the totals of the last.
 *
 * A piece whose request failed on the way (the connection broke, the panel
 * was briefly away, the bytes did not match) is tried again, a few times
 * with growing pauses: a cut costs that piece, never the file. A panel that
 * is busy is asked again after a second, without counting. Anything the
 * panel refuses for good (no such transfer, not the next piece, too large)
 * ends the transfer at once.
 */

/** Transfers this runner has open at most. */
export const RUNNER_TRANSFERS_MAX = 8;

export interface TransferTiming {
  /** The pauses before each new try of a piece whose request failed; their count is the tries. */
  retryMs: number[];
  /** The pause before asking a busy panel again (429). */
  busyMs: number;
  /** How often a busy panel is asked again before the transfer gives up. */
  busyTries: number;
  /** How long one piece's request may take, its body included. */
  pieceTimeoutMs: number;
}

const TIMING: TransferTiming = {
  retryMs: [1_000, 2_000, 4_000, 8_000, 15_000, 30_000],
  busyMs: 1_000,
  busyTries: 600,
  // 8 MiB at about 30 KB/s: a slow link still gets its pieces through.
  pieceTimeoutMs: 5 * 60_000,
};

const TRANSFER_ID = /^[A-Za-z0-9_-]{22}$/;
const COUNT = /^\d{1,15}$/;
const HASH = /^[A-Za-z0-9_-]{43}$/;

/** A piece that did not arrive whole: worth another try. */
class PieceBroken extends Error {}

/** Statuses a piece is tried again after (status 0: no answer came). 400: a piece cut short on the way. */
function triedAgain(status: number): boolean {
  return status === 0 || status === 400 || status === 401 || status === 408 || status >= 500;
}

function stopped(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error("The transfer was stopped");
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(stopped(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(stopped(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The body of an answer, at most `max` bytes; one that breaks off is a broken piece. */
async function readPiece(res: Response, max: number): Promise<Uint8Array> {
  const declared = res.headers.get("content-length");
  if (declared !== null && (!COUNT.test(declared) || Number(declared) > max)) {
    await res.body?.cancel().catch(() => {});
    throw new Error("The panel sent a piece larger than a piece may be");
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new Error("The panel sent a piece larger than a piece may be");
      }
      parts.push(value);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("The panel sent")) throw err;
    throw new PieceBroken(`A piece broke off on the way: ${err instanceof Error ? err.message : String(err)}`);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

interface FetchedPiece {
  bytes: Uint8Array;
  last: boolean;
  totalBytes: number | null;
  totalSha256: string | null;
}

export interface Received {
  bytes: number;
  sha256: string;
}

export class RunnerTransfers {
  private open = 0;
  private readonly timing: TransferTiming;
  /** The runner's own: once it stops, every transfer does. */
  private readonly stop: AbortSignal | undefined;
  private readonly max: number;

  constructor(
    private readonly client: PanelClient,
    /** `max`: fewer transfers at once than RUNNER_TRANSFERS_MAX, for a runner that may hold less in memory. */
    options: Partial<TransferTiming> & { signal?: AbortSignal; max?: number } = {},
  ) {
    const { signal, max, ...timing } = options;
    this.max = max ?? RUNNER_TRANSFERS_MAX;
    this.timing = { ...TIMING, ...timing };
    this.stop = signal;
  }

  private signalOf(own: AbortSignal | undefined): AbortSignal | undefined {
    if (own && this.stop) return AbortSignal.any([own, this.stop]);
    return own ?? this.stop;
  }

  /** How many transfers are open now. */
  get count(): number {
    return this.open;
  }

  /**
   * What the panel sends under `id`, as a stream that fetches a piece only
   * when its reader asks for one. At most `maxBytes`, and exactly `size`
   * where the order names one. `done` settles once the last piece's totals
   * held, or the stream failed.
   */
  receive(
    id: string,
    options: { maxBytes: number; size?: number; signal?: AbortSignal },
  ): { stream: ReadableStream<Uint8Array>; done: Promise<Received>; abort: () => void } {
    const release = this.take(id);
    const { maxBytes, size } = options;
    const signal = this.signalOf(options.signal);
    let ended = false;
    let index = 0;
    let total = 0;
    const hash = createHash("sha256");
    let resolve!: (value: Received) => void;
    let reject!: (err: Error) => void;
    const done = new Promise<Received>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Its failure is the stream's too: nobody has to wait for it.
    done.catch(() => {});
    const end = (err: Error) => {
      ended = true;
      release();
      reject(err);
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            if (ended) throw new Error("The transfer was ended");
            const piece = await this.tried(() => this.fetchPiece(id, index, signal), signal);
            total += piece.bytes.byteLength;
            if (total > maxBytes) {
              // An upload's hand-over to this node ends here: its refusal names the limit as a size.
              throw new HostError("TOO_LARGE", `The panel sends more than ${sizeText(maxBytes)}, which is more than may be taken`, {
                limit: maxBytes,
              });
            }
            if (size !== undefined && total > size) throw new Error("The panel sends more than the order said");
            if (!piece.last && piece.bytes.byteLength === 0) throw new Error("The panel sent an empty piece that is not the last");
            hash.update(piece.bytes);
            index++;
            if (!piece.last) {
              controller.enqueue(piece.bytes);
              return;
            }
            const sum = b64url(hash.digest());
            if (piece.totalBytes !== total || piece.totalSha256 !== sum || (size !== undefined && size !== total)) {
              throw new Error("What arrived does not match what the panel sent");
            }
            if (piece.bytes.byteLength) controller.enqueue(piece.bytes);
            controller.close();
            ended = true;
            release();
            resolve({ bytes: total, sha256: sum });
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            end(error);
            controller.error(error);
          }
        },
        cancel: () => end(new Error("The transfer was ended by its reader")),
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    // Whoever had it is done with it: what was not fetched is not fetched.
    const abort = () => {
      if (!ended) end(new Error("The transfer was ended"));
    };
    return { stream, done, abort };
  }

  /**
   * Sends `source` to the panel under `id`, in pieces, each once the panel
   * took the one before. At most `maxBytes`, and exactly `size` where it is
   * given (the panel is told it with the first piece). The source is let go
   * of when this fails.
   */
  async send(
    id: string,
    source: ReadableStream<Uint8Array>,
    options: { maxBytes: number; size?: number; signal?: AbortSignal },
  ): Promise<Received> {
    let release: (() => void) | null = null;
    try {
      release = this.take(id);
    } catch (err) {
      void source.cancel().catch(() => {});
      throw err;
    }
    try {
      return await this.push(id, source, options);
    } finally {
      release();
    }
  }

  /**
   * As `send`, for a source that holds something while it is open (a
   * connection to a helper): it is opened only once there is room for the
   * transfer, and closed however that ends. Cancelling the stream alone does
   * not do it: one nobody has read from yet may never hear of it.
   */
  async sendOpened(
    id: string,
    open: () => Promise<{ stream: ReadableStream<Uint8Array>; size?: number; close: () => void }>,
    options: { maxBytes: number; signal?: AbortSignal },
  ): Promise<Received> {
    const release = this.take(id);
    try {
      const { stream, size, close } = await open();
      try {
        return await this.push(id, stream, { ...options, ...(size !== undefined ? { size } : {}) });
      } finally {
        close();
      }
    } finally {
      release();
    }
  }

  private async push(
    id: string,
    source: ReadableStream<Uint8Array>,
    options: { maxBytes: number; size?: number; signal?: AbortSignal },
  ): Promise<Received> {
    const { maxBytes, size } = options;
    const signal = this.signalOf(options.signal);
    const pieces = new PieceReader(source);
    try {
      if (size !== undefined && size > maxBytes) {
        throw new HostError("TOO_LARGE", `The file has ${size} bytes, more than ${maxBytes} may be sent`);
      }
      const hash = createHash("sha256");
      let total = 0;
      for (let index = 0; ; index++) {
        const bytes = await pieces.take(PIECE_BYTES);
        total += bytes.byteLength;
        if (total > maxBytes) {
          throw new HostError("TOO_LARGE", `The file has more than ${maxBytes} bytes, more than may be sent`);
        }
        if (size !== undefined && total > size) throw new Error(`The file is larger than the size it said (${size} bytes)`);
        hash.update(bytes);
        const last = await pieces.atEnd();
        const headers: Record<string, string> = { [PIECE_HASH_HEADER]: b64url(sha256(bytes)) };
        if (index === 0 && size !== undefined) headers[DECLARED_SIZE_HEADER] = String(size);
        let sum = "";
        if (last) {
          if (size !== undefined && total !== size) throw new Error(`The file is not the size it said (${size} bytes)`);
          sum = b64url(hash.digest());
          headers[PIECE_LAST_HEADER] = "1";
          headers[TOTAL_BYTES_HEADER] = String(total);
          headers[TOTAL_HASH_HEADER] = sum;
        }
        await this.tried(async () => {
          const res = await this.client.piece("PUT", id, index, {
            body: bytes,
            headers,
            signal,
            timeoutMs: this.timing.pieceTimeoutMs,
          });
          await res.body?.cancel().catch(() => {});
        }, signal);
        if (last) return { bytes: total, sha256: sum };
      }
    } catch (err) {
      pieces.cancel();
      throw err;
    }
  }

  private take(id: string): () => void {
    if (!TRANSFER_ID.test(id)) throw new HostError("REFUSED", "Not a transfer");
    if (this.open >= this.max) {
      throw new HostError("REFUSED", "The node has too many transfers at once; try again shortly", { reason: "NODE_BUSY" });
    }
    this.open++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.open--;
    };
  }

  /** One piece's request, tried again where that can help. */
  private async tried<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    let failures = 0;
    let busy = 0;
    for (;;) {
      if (signal?.aborted) throw stopped(signal);
      try {
        return await work();
      } catch (err) {
        if (signal?.aborted) throw stopped(signal);
        const status = err instanceof PieceBroken ? 0 : err instanceof PanelError ? err.status : -1;
        if (status === 429 && busy < this.timing.busyTries) {
          busy++;
          await pause(this.timing.busyMs, signal);
          continue;
        }
        if (status < 0 || !triedAgain(status) || failures >= this.timing.retryMs.length) throw err;
        await pause(this.timing.retryMs[failures++], signal);
      }
    }
  }

  private async fetchPiece(id: string, index: number, signal: AbortSignal | undefined): Promise<FetchedPiece> {
    const res = await this.client.piece("GET", id, index, { signal, timeoutMs: this.timing.pieceTimeoutMs });
    const bytes = await readPiece(res, PIECE_BYTES);
    const said = res.headers.get(PIECE_HASH_HEADER);
    if (!said || b64url(sha256(bytes)) !== said) throw new PieceBroken("A piece did not match its checksum");
    const last = res.headers.get(PIECE_LAST_HEADER) === "1";
    const totalBytes = res.headers.get(TOTAL_BYTES_HEADER);
    const totalSha256 = res.headers.get(TOTAL_HASH_HEADER);
    return {
      bytes,
      last,
      totalBytes: totalBytes !== null && COUNT.test(totalBytes) ? Number(totalBytes) : null,
      totalSha256: totalSha256 !== null && HASH.test(totalSha256) ? totalSha256 : null,
    };
  }
}
