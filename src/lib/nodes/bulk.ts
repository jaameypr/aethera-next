import "server-only";

import { randomBytes } from "node:crypto";
import { b64url } from "@/host/protocol/codec";

/**
 * Bulk data between panel and runner, in pieces of at most PIECE_BYTES, each
 * its own request with its length and SHA-256 (design 5.4, spike "tunnel").
 *
 * The panel opens a transfer for one node and says how many pieces it has;
 * only that node's runner can send or fetch its pieces, and only while it is
 * open. What the pieces are for is the opener's business (stage 3 on).
 */

interface Upload {
  kind: "upload";
  nodeId: string;
  pieces: number;
  onPiece(index: number, bytes: Uint8Array): Promise<void>;
  expiresAt: number;
}

interface Download {
  kind: "download";
  nodeId: string;
  pieces: number;
  piece(index: number): Promise<Uint8Array>;
  expiresAt: number;
}

type Transfer = Upload | Download;

declare global {
  var aetheraRunnerTransfers: Map<string, Transfer> | undefined;
}

function transfers(): Map<string, Transfer> {
  return (globalThis.aetheraRunnerTransfers ??= new Map());
}

/** A transfer no piece has come for in this long is closed. */
const TRANSFER_IDLE_MS = 10 * 60_000;
export const TRANSFER_ID = /^[A-Za-z0-9_-]{22}$/;
/** 8 MiB pieces: 100 000 of them are 800 GiB, more than a transfer will ever be. */
export const MAX_PIECES = 100_000;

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
  options: { pieces: number; onPiece(index: number, bytes: Uint8Array): Promise<void> },
): string {
  return open({ kind: "upload", nodeId, ...options, expiresAt: Date.now() + TRANSFER_IDLE_MS });
}

export function openDownload(
  nodeId: string,
  options: { pieces: number; piece(index: number): Promise<Uint8Array> },
): string {
  return open({ kind: "download", nodeId, ...options, expiresAt: Date.now() + TRANSFER_IDLE_MS });
}

export function closeTransfer(id: string): void {
  transfers().delete(id);
}

/** Closes every transfer of a node (revoked). */
export function closeTransfersOf(nodeId: string): void {
  for (const [id, t] of transfers()) if (t.nodeId === nodeId) transfers().delete(id);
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
  if (t.expiresAt <= now) {
    transfers().delete(id);
    return null;
  }
  if (t.nodeId !== nodeId || t.kind !== kind || !Number.isSafeInteger(index) || index < 0 || index >= t.pieces) {
    return null;
  }
  t.expiresAt = now + TRANSFER_IDLE_MS;
  return t as Extract<Transfer, { kind: K }>;
}
