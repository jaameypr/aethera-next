import { timingSafeEqual } from "node:crypto";
import { b64url, sha256 } from "@/host/protocol/codec";
import { PIECE_BYTES, PIECE_HASH_HEADER } from "@/host/protocol/messages";
import { findTransfer } from "@/lib/nodes/bulk";
import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { GatewayError, readBytes } from "@/lib/nodes/limits";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ transfer: string; index: string }> };

async function piece(params: Context["params"]): Promise<{ transfer: string; index: number }> {
  const { transfer, index } = await params;
  if (!/^\d{1,6}$/.test(index)) throw new GatewayError(404, "No such piece");
  return { transfer, index: Number(index) };
}

/**
 * PUT /api/runner/bulk/<transfer>/<index> — one piece of an upload from the
 * node: at most 8 MiB, its length given, its SHA-256 in a header and checked.
 */
export const PUT = runnerRoute<Context>(async (req, { params }) => {
  const { nodeId } = await authenticateRunner(req);
  const { transfer, index } = await piece(params);
  const upload = findTransfer(transfer, index, nodeId, "upload");
  if (!upload) throw new GatewayError(404, "No such piece");

  const hash = req.headers.get(PIECE_HASH_HEADER) ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(hash)) throw new GatewayError(400, "No checksum");
  if (req.headers.get("content-length") === null) throw new GatewayError(411, "Length required");
  const bytes = await readBytes(req, PIECE_BYTES);
  if (!timingSafeEqual(Buffer.from(b64url(sha256(bytes))), Buffer.from(hash))) {
    throw new GatewayError(400, "The piece does not match its checksum");
  }
  await upload.onPiece(index, bytes);
  return runnerJson({ ok: true });
});

/** GET /api/runner/bulk/<transfer>/<index> — one piece of a download to the node, with its checksum. */
export const GET = runnerRoute<Context>(async (req, { params }) => {
  const { nodeId } = await authenticateRunner(req);
  const { transfer, index } = await piece(params);
  const download = findTransfer(transfer, index, nodeId, "download");
  if (!download) throw new GatewayError(404, "No such piece");

  const bytes = await download.piece(index);
  if (bytes.byteLength > PIECE_BYTES) throw new Error("A piece of a download is larger than a piece may be");
  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "no-store",
      [PIECE_HASH_HEADER]: b64url(sha256(bytes)),
    },
  });
});
