import { HostError, UploadOffsetError } from "@/host/errors";
import { PIECE_MAX_BYTES } from "@/host/guard";
import { badRequest, errorResponse } from "@/lib/api/errors";

/** The text of the refusal for a piece that is too large. */
function pieceTooLarge(): HostError {
  return new HostError("TOO_LARGE", `A piece may be at most ${PIECE_MAX_BYTES} bytes`);
}

/**
 * The body of a request as one piece. A piece above PIECE_MAX_BYTES is refused
 * (TOO_LARGE) by its content-length, or while it is read, as soon as what has
 * arrived passes the limit: the rest is not read.
 */
export async function readPiece(req: Request): Promise<Uint8Array> {
  // A missing, non-numeric or negative content-length skips this early check;
  // the count while streaming below still bounds the read.
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > PIECE_MAX_BYTES) throw pieceTooLarge();

  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > PIECE_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw pieceTooLarge();
    }
    parts.push(value);
  }
  const piece = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    piece.set(part, at);
    at += part.byteLength;
  }
  return piece;
}

/** The X-Upload-Offset header: a whole number from 0. */
export function pieceOffset(req: Request): number {
  const raw = req.headers.get("x-upload-offset");
  const offset = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(offset)) throw badRequest("Valid X-Upload-Offset header required");
  return offset;
}

/**
 * The answer to a piece that failed. A piece for another place than where the
 * upload stands is told the size it has, so a browser can go on from there.
 */
export function pieceError(err: unknown): Response {
  if (err instanceof UploadOffsetError) {
    return Response.json({ error: err.message, code: "UPLOAD_OFFSET", size: err.size }, { status: 409 });
  }
  return errorResponse(err);
}
