import { HostError, TooManyUploadsError, UploadOffsetError } from "@/host/errors";
import { PIECE_MAX_BYTES } from "@/host/guard";
import { sizeText } from "@/host/rules/sizes";
import { uploadMaxBytes } from "@/host/limits";
import { badRequest, errorResponse } from "@/lib/api/errors";

/**
 * The refusal for a piece that is too large. The page cuts its pieces smaller:
 * named PIECE_TOO_LARGE, it is not said as a file too large for the host.
 */
function pieceTooLarge(): HostError {
  return new HostError("TOO_LARGE", `A piece may be at most ${sizeText(PIECE_MAX_BYTES)}`, { reason: "PIECE_TOO_LARGE" });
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
  // Each chunk is copied into one buffer as it arrives and not kept. With a
  // valid declared length the buffer has that size; otherwise it starts small
  // and doubles up to PIECE_MAX_BYTES. It grows the same way if more arrives
  // than was declared, so nothing is written past its end.
  const size = Number(declared);
  let buffer = new Uint8Array(
    declared !== null && Number.isInteger(size) && size > 0 ? size : 64 * 1024,
  );
  let total = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > PIECE_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw pieceTooLarge();
    }
    if (total + value.byteLength > buffer.byteLength) {
      let next = buffer.byteLength * 2;
      while (next < total + value.byteLength) next *= 2;
      const grown = new Uint8Array(Math.min(next, PIECE_MAX_BYTES));
      grown.set(buffer.subarray(0, total));
      buffer = grown;
    }
    buffer.set(value, total);
    total += value.byteLength;
  }
  return buffer.subarray(0, total);
}

/** The X-Upload-Offset header: a whole number from 0. */
export function pieceOffset(req: Request): number {
  const raw = req.headers.get("x-upload-offset");
  const offset = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(offset)) throw badRequest("Valid X-Upload-Offset header required");
  return offset;
}

/**
 * The X-Upload-Size header: the whole upload's size, as the browser declares
 * it, from 0 to what an upload may hold. It is not trusted: the staging
 * refuses a piece that would take the upload past it.
 */
export function declaredSize(req: Request): number {
  const raw = req.headers.get("x-upload-size");
  const size = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(size)) throw badRequest("Valid X-Upload-Size header required");
  const max = uploadMaxBytes();
  // The limit goes with the refusal, for a page that says it in its user's language.
  if (size > max) throw new HostError("TOO_LARGE", `A file may be at most ${sizeText(max)}`, { limit: max });
  return size;
}

/**
 * The answer to a piece or a finish that failed. A piece for another place than where the
 * upload stands is told the size it has, so a browser can go on from there. A
 * user with too many uploads open is told to wait.
 */
export function pieceError(err: unknown): Response {
  if (err instanceof UploadOffsetError) {
    return Response.json({ error: err.message, code: "UPLOAD_OFFSET", size: err.size }, { status: 409 });
  }
  if (err instanceof TooManyUploadsError) {
    return Response.json({ error: err.message, code: "UPLOADS_OPEN" }, { status: 429 });
  }
  return errorResponse(err);
}
