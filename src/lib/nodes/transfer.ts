import "server-only";

import { createHash } from "node:crypto";
import { HostError } from "@/host/errors";
import { b64url, sha256 } from "@/host/protocol/codec";
import { PIECE_BYTES } from "@/host/protocol/messages";
import { PieceReader } from "@/host/protocol/pieces";
import {
  closeTransfer,
  countTransfers,
  forgetBulk,
  MAX_PIECES,
  openDownload,
  openUpload,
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
/**
 * Of those, what users' uploads and downloads may hold together. The rest is
 * kept for work the panel does itself (a modpack handed to a new server's
 * node; backups and moves), so no user can keep it from being done.
 */
export const USER_TRANSFERS_PER_NODE = 6;
/** A user's downloads from nodes open at once, whichever node and server. */
export const DOWNLOADS_PER_USER = 2;
/** A server's downloads open at once, whoever started them. */
export const DOWNLOADS_PER_SERVER = 2;

export const transferTiming = {
  /** How long a piece waits for the reader to take the one before; then it is asked for again (429). */
  roomWaitMs: 30_000,
  /** How long a user's upload waits for a free slot on its node before it is refused. */
  userUploadWaitMs: 30_000,
  /** How long work the panel does itself waits for one. */
  panelWaitMs: 2 * 60_000,
  /** How often a transfer that waits for a slot looks again. */
  slotPollMs: 250,
};

/**
 * What a transfer is for, and so which slots it may take: work the panel
 * does itself, or a user's upload to or download from a node (with who
 * started it and of which server, where that is known).
 */
export type TransferPurpose =
  | { kind: "panel" }
  | { kind: "user-upload"; userId?: string; serverId?: string }
  | { kind: "user-download"; userId?: string; serverId?: string };

const PANEL_WORK: TransferPurpose = { kind: "panel" };

/** No slot is free for it now; one may be in a moment. A page says it as NODE_BUSY. */
class NoRoom extends HostError {
  constructor() {
    super("REFUSED", "The node has too many transfers at once; try again shortly", { reason: "NODE_BUSY" });
  }
}

/** Whether a refusal is for want of a free slot, which may be free in a moment. */
export function isNoRoom(err: unknown): boolean {
  return err instanceof NoRoom;
}

function purposeOf(value: unknown): TransferPurpose {
  return (value as TransferPurpose | undefined) ?? PANEL_WORK;
}

function makeRoom(nodeId: string, purpose: TransferPurpose): void {
  if (countTransfers(nodeId) >= TRANSFERS_PER_NODE) throw new NoRoom();
  if (purpose.kind === "panel") return;
  if (countTransfers(nodeId, (p) => purposeOf(p).kind !== "panel") >= USER_TRANSFERS_PER_NODE) throw new NoRoom();
  if (purpose.kind !== "user-download") return;
  const downloads = (match: (p: TransferPurpose & { kind: "user-download" }) => boolean) =>
    countTransfers(null, (p) => {
      const of = purposeOf(p);
      return of.kind === "user-download" && match(of);
    });
  if (purpose.userId !== undefined && downloads((p) => p.userId === purpose.userId) >= DOWNLOADS_PER_USER) {
    throw new HostError(
      "REFUSED",
      `You have ${DOWNLOADS_PER_USER} downloads open already; try again when a download has finished`,
    );
  }
  if (purpose.serverId !== undefined && downloads((p) => p.serverId === purpose.serverId) >= DOWNLOADS_PER_SERVER) {
    throw new HostError(
      "REFUSED",
      `This server has ${DOWNLOADS_PER_SERVER} downloads open already; try again when a download has finished`,
    );
  }
}

/**
 * Whether a transfer for `purpose` could be opened on the node now: throws
 * the refusal it would get. Reserves nothing (a download is asked about
 * before the browser starts it, which shows nothing of a refusal).
 */
export function assertTransferRoom(nodeId: string, purpose: TransferPurpose): void {
  makeRoom(nodeId, purpose);
}

/**
 * Users' uploads that may wait for a slot of one node at once. Each holds
 * what it is to send while it waits; one more is refused at once.
 */
export const UPLOADS_WAITING_PER_NODE = 4;

/** Users' uploads waiting for a slot, by node. */
const uploadsWaiting = new Map<string, number>();

/**
 * `open` once a slot of the node is free: at once, or after waiting as long
 * as the purpose may (a user's download does not wait, and no more than
 * UPLOADS_WAITING_PER_NODE users' uploads wait at once). The check and the
 * opening are one step, so two that wait never both take the last slot.
 */
async function whenFree<T>(nodeId: string, purpose: TransferPurpose, open: () => T): Promise<T> {
  const waitMs =
    purpose.kind === "panel"
      ? transferTiming.panelWaitMs
      : purpose.kind === "user-upload"
        ? transferTiming.userUploadWaitMs
        : 0;
  const until = Date.now() + waitMs;
  let waiting = false;
  try {
    for (;;) {
      try {
        return open();
      } catch (err) {
        const left = until - Date.now();
        if (!(err instanceof NoRoom) || left <= 0) throw err;
        if (!waiting && purpose.kind === "user-upload") {
          const already = uploadsWaiting.get(nodeId) ?? 0;
          if (already >= UPLOADS_WAITING_PER_NODE) throw err;
          uploadsWaiting.set(nodeId, already + 1);
          waiting = true;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(transferTiming.slotPollMs, left)));
      }
    }
  } finally {
    if (waiting) {
      const left = (uploadsWaiting.get(nodeId) ?? 1) - 1;
      if (left > 0) uploadsWaiting.set(nodeId, left);
      else uploadsWaiting.delete(nodeId);
    }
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
  private readonly reader: PieceReader;

  constructor(source: Uint8Array | ReadableStream<Uint8Array>) {
    this.reader = new PieceReader(source);
  }

  async piece(index: number): Promise<ServedPiece> {
    if (index === this.at && this.current) return this.current;
    if (index !== this.at + 1 || this.current?.last) throw new GatewayError(409, "Not the next piece");
    const bytes = await this.reader.take(PIECE_BYTES);
    const last = await this.reader.atEnd();
    this.hash.update(bytes);
    this.total += bytes.byteLength;
    this.current = last
      ? { bytes, last: true, totalBytes: this.total, totalSha256: b64url(this.hash.digest()) }
      : { bytes };
    this.at = index;
    return this.current;
  }

  cancel(): void {
    this.reader.cancel();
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
 * no piece was handed out for two minutes. Refused (and the source left as
 * it is) if no slot is free for `purpose`.
 */
export function sendToNode(
  nodeId: string,
  source: Uint8Array | ReadableStream<Uint8Array>,
  purpose: TransferPurpose = PANEL_WORK,
): OutgoingTransfer {
  makeRoom(nodeId, purpose);
  const pieces = new PieceSource(source);
  const turn = oneAtATime();
  const id: string = openDownload(nodeId, {
    pieces: MAX_PIECES,
    purpose,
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
export function receiveFromNode(
  nodeId: string,
  options: { maxBytes: number },
  purpose: TransferPurpose = PANEL_WORK,
): IncomingTransfer {
  makeRoom(nodeId, purpose);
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
    purpose,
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

// ---------------------------------------------------------------------------
// A transfer for an order
// ---------------------------------------------------------------------------

/** What an order names of its transfer: its id, and its size where the panel knows it. */
export interface TransferArgs {
  transfer: string;
  size?: number;
}

/**
 * Has a node fetch `source` for an order: a transfer is opened once a slot
 * is free for `purpose`, `order` is sent with what it names of it, and the
 * transfer is closed once the order is answered. Whatever happens (no slot,
 * the order failed, all of it went), the source is let go of.
 */
export async function sendForOrder<T>(
  nodeId: string,
  source: Uint8Array | ReadableStream<Uint8Array>,
  purpose: TransferPurpose,
  order: (transfer: TransferArgs) => Promise<T>,
): Promise<T> {
  let outgoing: OutgoingTransfer | null = null;
  try {
    outgoing = await whenFree(nodeId, purpose, () => sendToNode(nodeId, source, purpose));
    return await order({ transfer: outgoing.id, ...(outgoing.size !== null ? { size: outgoing.size } : {}) });
  } finally {
    // Closing it lets go of the source it holds.
    if (outgoing) outgoing.close();
    else if (!(source instanceof Uint8Array)) await source.cancel().catch(() => {});
  }
}

/**
 * Has a node send something for an order: a transfer is opened once a slot
 * is free for `purpose` (a user's download is refused at once), `order` is
 * sent with its id, and what arrives is handed on as a stream once its
 * first piece did, with the size the node said. A failure of the order
 * before that is the call's, one after it the stream's; once the order is
 * answered, nothing more comes.
 */
export async function receiveForOrder(
  nodeId: string,
  purpose: TransferPurpose,
  options: { maxBytes: number },
  order: (transfer: TransferArgs) => Promise<void>,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null }> {
  const incoming = await whenFree(nodeId, purpose, () => receiveFromNode(nodeId, options, purpose));
  const answered = order({ transfer: incoming.id });
  answered.then(
    // All of it arrived before the runner answered: nothing more will come.
    () => incoming.close(),
    (err: Error) => incoming.fail(err),
  );
  try {
    const { size } = await Promise.race([incoming.started, answered.then(() => incoming.started)]);
    return { stream: incoming.stream, size };
  } catch (err) {
    incoming.close();
    throw err;
  }
}

/** Every transfer gone, as after a restart of the panel (tests). */
export function forgetTransfers(): void {
  forgetBulk();
}
