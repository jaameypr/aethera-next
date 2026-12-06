import "server-only";

import { randomBytes } from "node:crypto";
import { b64url } from "@/host/protocol/codec";
import { TRANSFER_MAX_PIECES } from "@/host/protocol/messages";

/**
 * Bulk data between panel and runner, in pieces of at most PIECE_BYTES, each
 * its own request with its length and SHA-256 (design 5.4, spike "tunnel").
 *
 * The panel opens a transfer for one node and says how many pieces it may
 * have; only that node's runner can send or fetch its pieces, and only while
 * it is open. What the pieces are for is the opener's business (see
 * transfer.ts for files).
 */

/** What a piece says of itself besides its bytes (headers of the request). */
export interface PieceMeta {
  /** The last piece of the transfer. */
  last: boolean;
  /** On the last piece: the whole, as its sender counted it. */
  totalBytes?: number;
  totalSha256?: string;
  /** On the first piece, where the sender knows it: how many bytes will come. */
  size?: number;
}

/** A piece the panel hands out, with what it says of itself. */
export interface ServedPiece {
  bytes: Uint8Array;
  last?: boolean;
  totalBytes?: number;
  totalSha256?: string;
}

/**
 * Lets a piece the node sends in before a byte of it is read: throws a
 * refusal (404, 409, 429) or gives back what to call once the piece is done
 * with. So a piece that has to wait never waits with its bytes held.
 */
export type Admit = (index: number) => Promise<() => void>;

interface Upload {
  kind: "upload";
  nodeId: string;
  /** What it is for, as its opener says: counted by transferCount. */
  purpose?: unknown;
  pieces: number;
  admit?: Admit;
  onPiece(index: number, bytes: Uint8Array, meta: PieceMeta): Promise<void>;
  expiresAt: number;
  /** Pieces on their way now, and since when the last of them is. */
  inFlight: number;
  flightSince: number;
  onClose?: () => void;
}

interface Download {
  kind: "download";
  nodeId: string;
  purpose?: unknown;
  pieces: number;
  piece(index: number): Promise<Uint8Array | ServedPiece>;
  expiresAt: number;
  inFlight: number;
  flightSince: number;
  onClose?: () => void;
}

type Transfer = Upload | Download;

declare global {
  var aetheraRunnerTransfers: Map<string, Transfer> | undefined;
}

function transfers(): Map<string, Transfer> {
  return (globalThis.aetheraRunnerTransfers ??= new Map());
}

export const bulkTiming = {
  /**
   * A transfer no piece has moved in for this long is closed: its reader
   * stopped taking it. A piece that is on its way keeps it open, however
   * slowly it goes; one asked for again because the reader is busy (429)
   * does not count.
   */
  idleMs: 2 * 60_000,
  /**
   * A piece on its way longer than this keeps nothing open: the runner
   * gives up on a piece after five minutes.
   */
  flightMaxMs: 6 * 60_000,
};

/** Whether a transfer's time ran out: idle, and no piece on its way (or one that hangs). */
function expired(t: Transfer, now: number): boolean {
  if (t.expiresAt > now) return false;
  return t.inFlight === 0 || now - t.flightSince >= bulkTiming.flightMaxMs;
}
export const TRANSFER_ID = /^[A-Za-z0-9_-]{22}$/;
export const MAX_PIECES = TRANSFER_MAX_PIECES;

function open(transfer: Transfer): string {
  if (!Number.isSafeInteger(transfer.pieces) || transfer.pieces < 1 || transfer.pieces > MAX_PIECES) {
    throw new Error("Not a number of pieces");
  }
  const id = b64url(randomBytes(16));
  transfers().set(id, transfer);
  return id;
}

export function openUpload(
  nodeId: string,
  options: {
    pieces: number;
    purpose?: unknown;
    admit?: Admit;
    onPiece(index: number, bytes: Uint8Array, meta: PieceMeta): Promise<void>;
    onClose?: () => void;
  },
): string {
  return open({ kind: "upload", nodeId, ...options, expiresAt: Date.now() + bulkTiming.idleMs, inFlight: 0, flightSince: 0 });
}

export function openDownload(
  nodeId: string,
  options: {
    pieces: number;
    purpose?: unknown;
    piece(index: number): Promise<Uint8Array | ServedPiece>;
    onClose?: () => void;
  },
): string {
  return open({ kind: "download", nodeId, ...options, expiresAt: Date.now() + bulkTiming.idleMs, inFlight: 0, flightSince: 0 });
}

/** Ends a transfer; its opener is told once (onClose). */
function end(id: string, t: Transfer): void {
  if (transfers().get(id) !== t) return;
  transfers().delete(id);
  try {
    t.onClose?.();
  } catch (err) {
    console.warn("[nodes] Ending a transfer failed:", err);
  }
}

export function closeTransfer(id: string): void {
  const t = transfers().get(id);
  if (t) end(id, t);
}

/** Closes every transfer of a node (revoked). */
export function closeTransfersOf(nodeId: string): void {
  for (const [id, t] of [...transfers()]) if (t.nodeId === nodeId) end(id, t);
}

/**
 * How many transfers are open whose node and purpose `match` (null: of any
 * node); those whose time ran out are closed first. An idle transfer is
 * closed only when it is looked at, here or by a piece that comes for it.
 */
export function countTransfers(
  nodeId: string | null,
  match: (purpose: unknown) => boolean = () => true,
  now = Date.now(),
): number {
  let count = 0;
  for (const [id, t] of [...transfers()]) {
    if (expired(t, now)) {
      end(id, t);
      continue;
    }
    if ((nodeId === null || t.nodeId === nodeId) && match(t.purpose)) count++;
  }
  return count;
}

/** How many transfers of a node are open; those whose time ran out are closed first. */
export function transferCount(nodeId: string, now = Date.now()): number {
  return countTransfers(nodeId, () => true, now);
}

/**
 * The transfer `id` of kind `kind`, if it is open and belongs to `nodeId`
 * and has a piece `index`. Anything else is as if there were none.
 */
export function findTransfer<K extends Transfer["kind"]>(
  id: string,
  index: number,
  nodeId: string,
  kind: K,
): Extract<Transfer, { kind: K }> | null {
  if (!TRANSFER_ID.test(id)) return null;
  const t = transfers().get(id);
  const now = Date.now();
  if (!t) return null;
  if (expired(t, now)) {
    end(id, t);
    return null;
  }
  if (t.nodeId !== nodeId || t.kind !== kind || !Number.isSafeInteger(index) || index < 0 || index >= t.pieces) {
    return null;
  }
  return t as Extract<Transfer, { kind: K }>;
}

/**
 * The transfer `id` is kept open for another while: its reader is not why
 * a piece has to wait (all places to read one are taken).
 */
export function keepTransfer(id: string): void {
  const t = transfers().get(id);
  if (t) t.expiresAt = Date.now() + bulkTiming.idleMs;
}

/**
 * A piece of the transfer `id` is on its way: let in and being read, or
 * being fetched. Until the returned function is called the transfer does
 * not run out of time; then it has another while.
 */
export function pieceOnItsWay(id: string): () => void {
  const t = transfers().get(id);
  if (!t) return () => {};
  const now = Date.now();
  t.inFlight++;
  t.flightSince = now;
  t.expiresAt = now + bulkTiming.idleMs;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    t.inFlight = Math.max(0, t.inFlight - 1);
    t.expiresAt = Date.now() + bulkTiming.idleMs;
  };
}

/** Every transfer gone, as after a restart of the panel (tests). */
export function forgetBulk(): void {
  for (const [id, t] of [...transfers()]) end(id, t);
}
