import { timingSafeEqual } from "node:crypto";
import { b64url, sha256 } from "@/host/protocol/codec";
import {
  DECLARED_SIZE_HEADER,
  PIECE_BYTES,
  PIECE_HASH_HEADER,
  PIECE_LAST_HEADER,
  TOTAL_BYTES_HEADER,
  TOTAL_HASH_HEADER,
} from "@/host/protocol/messages";
import { findTransfer, keepTransfer, pieceOnItsWay, type PieceMeta } from "@/lib/nodes/bulk";
import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { GatewayError, readBytes, takeLargeBodySlot } from "@/lib/nodes/limits";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ transfer: string; index: string }> };

const HASH = /^[A-Za-z0-9_-]{43}$/;
const COUNT = /^\d{1,15}$/;

async function piece(params: Context["params"]): Promise<{ transfer: string; index: number }> {
  const { transfer, index } = await params;
  if (!/^\d{1,6}$/.test(index)) throw new GatewayError(404, "No such piece");
  return { transfer, index: Number(index) };
}

/** What a piece says of itself, from its headers; 400 for anything not well-formed. */
function meta(req: Request): PieceMeta {
  const last = req.headers.get(PIECE_LAST_HEADER);
  const totalBytes = req.headers.get(TOTAL_BYTES_HEADER);
  const totalSha256 = req.headers.get(TOTAL_HASH_HEADER);
  const size = req.headers.get(DECLARED_SIZE_HEADER);
  if (last !== null && last !== "1") throw new GatewayError(400, "Not a last-piece mark");
  if (totalBytes !== null && !COUNT.test(totalBytes)) throw new GatewayError(400, "Not a total");
  if (totalSha256 !== null && !HASH.test(totalSha256)) throw new GatewayError(400, "Not a total checksum");
  if (size !== null && !COUNT.test(size)) throw new GatewayError(400, "Not a size");
  if (last === "1" && (totalBytes === null || totalSha256 === null)) {
    throw new GatewayError(400, "The last piece names the total and its checksum");
  }
  return {
    last: last === "1",
    ...(totalBytes !== null ? { totalBytes: Number(totalBytes) } : {}),
    ...(totalSha256 !== null ? { totalSha256 } : {}),
    ...(size !== null ? { size: Number(size) } : {}),
  };
}

/**
 * PUT /api/runner/bulk/<transfer>/<index> — one piece of what the node
 * sends: at most 8 MiB, its length given, its SHA-256 in a header and
 * checked. The last piece names the whole's length and checksum. A piece is
 * let in before a byte of it is read (in order, one per transfer at a time,
 * when its reader has room), and a node has at most two pieces read and
 * handed on at once: what has to wait is asked for again (429), unread.
 *
 * For a runner of either role: a CloudNet node's templates, files and
 * backups come this way too. A transfer is one node's alone (findTransfer).
 */
export const PUT = runnerRoute<Context>(async (req, { params }) => {
  const { nodeId } = await authenticateRunner(req);
  const { transfer, index } = await piece(params);
  const upload = findTransfer(transfer, index, nodeId, "upload");
  if (!upload) throw new GatewayError(404, "No such piece");

  const hash = req.headers.get(PIECE_HASH_HEADER) ?? "";
  if (!HASH.test(hash)) throw new GatewayError(400, "No checksum");
  if (req.headers.get("content-length") === null) throw new GatewayError(411, "Length required");
  const said = meta(req);

  // Waits for the reader; a piece asked for again because it does not read
  // (429) does not keep the transfer open.
  const admitted = upload.admit ? await upload.admit(index) : () => {};
  try {
    const release = takeLargeBodySlot(nodeId, "bulk");
    if (!release) {
      // Not the reader's doing: the transfer is kept open.
      keepTransfer(transfer);
      throw new GatewayError(429, "Too many pieces at once; send it again shortly");
    }
    // Let in: on its way until it is read and handed on, however slowly it comes.
    const landed = pieceOnItsWay(transfer);
    try {
      const bytes = await readBytes(req, PIECE_BYTES);
      if (!timingSafeEqual(Buffer.from(b64url(sha256(bytes))), Buffer.from(hash))) {
        throw new GatewayError(400, "The piece does not match its checksum");
      }
      await upload.onPiece(index, bytes, said);
    } finally {
      landed();
      release();
    }
  } finally {
    admitted();
  }
  return runnerJson({ ok: true });
});

/** GET /api/runner/bulk/<transfer>/<index> — one piece of what the panel sends the node, with its checksum. */
export const GET = runnerRoute<Context>(async (req, { params }) => {
  const { nodeId } = await authenticateRunner(req);
  const { transfer, index } = await piece(params);
  const download = findTransfer(transfer, index, nodeId, "download");
  if (!download) throw new GatewayError(404, "No such piece");

  // On its way from now until its body went out, however slowly it goes.
  const sent = pieceOnItsWay(transfer);
  let p: { bytes: Uint8Array; last?: boolean; totalBytes?: number; totalSha256?: string };
  try {
    const served = await download.piece(index);
    p = served instanceof Uint8Array ? { bytes: served } : served;
    if (p.bytes.byteLength > PIECE_BYTES) throw new Error("A piece of a download is larger than a piece may be");
  } catch (err) {
    sent();
    throw err;
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(p.bytes.byteLength),
    "Cache-Control": "no-store",
    [PIECE_HASH_HEADER]: b64url(sha256(p.bytes)),
  };
  if (p.last) {
    headers[PIECE_LAST_HEADER] = "1";
    headers[TOTAL_BYTES_HEADER] = String(p.totalBytes);
    headers[TOTAL_HASH_HEADER] = String(p.totalSha256);
  }
  // The piece as it is held: a piece asked for again is not copied again.
  return new Response(goingOut(p.bytes, sent), { headers });
});

/** A piece's bytes as a body that says when it went out, or was given up. */
function goingOut(bytes: Uint8Array, done: () => void): ReadableStream<Uint8Array> {
  const CHUNK = 256 * 1024;
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (at < bytes.byteLength) {
          controller.enqueue(bytes.subarray(at, Math.min(at + CHUNK, bytes.byteLength)));
          at += CHUNK;
        }
        if (at >= bytes.byteLength) {
          controller.close();
          done();
        }
      },
      cancel() {
        done();
      },
    },
    { highWaterMark: 0 },
  );
}
