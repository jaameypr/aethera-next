export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export const PIECE_BYTES = 5 * 1024 * 1024;

/** Tries in a row that get nowhere (no answer, a 5xx, no progress) after which an upload is given up. */
export const TRIES_WITHOUT_PROGRESS = 10;
const PIECE_TIMEOUT_MS = 120_000;

export type UploadFailure = "gaveUp" | "refused" | "cancelled";

export class UploadError extends Error {
  readonly kind: UploadFailure;
  readonly status?: number;
  /** The panel's code for a refusal, where it gave one (UPLOADS_OPEN). */
  readonly code?: string;

  constructor(kind: UploadFailure, message: string = kind, status?: number, code?: string) {
    super(message);
    this.name = "UploadError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

/** The panel's refusal of a request, as an UploadError with its text and code. */
export function refusal(status: number, body: { error?: unknown; code?: unknown }): UploadError {
  const message = typeof body.error === "string" ? body.error : `Upload refused (${status})`;
  return new UploadError("refused", message, status, typeof body.code === "string" ? body.code : undefined);
}

export interface UploadTarget {
  url: string;
  method: "PUT" | "POST";
  uploadId: string;
  headers?: Record<string, string>;
}

export interface SendOptions {
  onProgress?: (p: UploadProgress) => void;
  signal?: AbortSignal;
  /** Milliseconds to wait before try number `attempt` (0-based) after a failure. */
  waitMs?: (attempt: number) => number;
}

type PieceResult =
  | { type: "ok"; size?: number }
  | { type: "offset"; size: number }
  | { type: "retry" }
  | { type: "refused"; error: UploadError };

/** The wait before try number `attempt` (0-based): 1 s, 2 s, 4 s ... at most 30 s. */
export function defaultWaitMs(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 30_000);
}

/** Waits `ms`, or throws a cancelled error as soon as the signal aborts. */
export function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadError("cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseBody(text: string): { error?: unknown; code?: unknown; size?: unknown } {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function sendPiece(
  piece: Blob,
  offset: number,
  total: number,
  target: UploadTarget,
  signal: AbortSignal | undefined,
  onBytes: (loaded: number) => void,
): Promise<PieceResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(target.method, target.url);
    xhr.timeout = PIECE_TIMEOUT_MS;
    for (const [k, v] of Object.entries(target.headers ?? {})) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-Upload-Id", target.uploadId);
    xhr.setRequestHeader("X-Upload-Offset", String(offset));
    xhr.setRequestHeader("X-Upload-Size", String(total));

    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => signal?.removeEventListener("abort", onAbort);

    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) onBytes(e.loaded);
    });
    xhr.onload = () => {
      done();
      const body = parseBody(xhr.responseText);
      const size = typeof body.size === "number" ? body.size : undefined;
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ type: "ok", size });
      } else if (xhr.status === 409 && body.code === "UPLOAD_OFFSET" && size !== undefined) {
        resolve({ type: "offset", size });
      } else if (xhr.status >= 500) {
        resolve({ type: "retry" });
      } else {
        resolve({ type: "refused", error: refusal(xhr.status, body) });
      }
    };
    xhr.onerror = () => {
      done();
      resolve({ type: "retry" });
    };
    xhr.ontimeout = () => {
      done();
      resolve({ type: "retry" });
    };
    xhr.onabort = () => {
      done();
      reject(new UploadError("cancelled"));
    };
    xhr.send(piece);
  });
}

/**
 * Sends a file to the target in pieces, each at the offset where the upload
 * stands. A dropped piece is sent again after a wait; the size the panel
 * answers decides where to go on.
 */
export async function sendInPieces(
  file: Blob,
  target: UploadTarget,
  options: SendOptions = {},
): Promise<void> {
  const { onProgress, signal } = options;
  const waitMs = options.waitMs ?? defaultWaitMs;
  const total = file.size;
  let offset = 0;
  let failures = 0;

  const report = (loaded: number) =>
    onProgress?.({
      loaded,
      total,
      percent: total === 0 ? 100 : Math.round((loaded / total) * 100),
    });

  do {
    if (signal?.aborted) throw new UploadError("cancelled");

    const piece = file.slice(offset, offset + PIECE_BYTES);
    const result = await sendPiece(piece, offset, total, target, signal, (loaded) =>
      report(Math.min(total, offset + loaded)),
    );

    if (result.type === "refused") throw result.error;

    if (result.type === "ok" || result.type === "offset") {
      const next = result.size ?? offset + piece.size;
      failures = next > offset ? 0 : failures + 1;
      offset = next;
      report(Math.min(offset, total));
      if (failures >= TRIES_WITHOUT_PROGRESS) throw new UploadError("gaveUp");
      continue;
    }

    failures++;
    if (failures >= TRIES_WITHOUT_PROGRESS) throw new UploadError("gaveUp");
    await wait(waitMs(failures - 1), signal);
  } while (offset < total);
}

/** Text to show for a failed upload: the client's own texts go through i18n. */
export function uploadErrorText(
  err: unknown,
  t: (key: string) => string,
  fallback: string,
): string {
  if (err instanceof UploadError) {
    if (err.kind === "gaveUp") return t("uploads.gaveUp");
    if (err.kind === "cancelled") return t("uploads.cancelled");
    if (err.status === 429 && err.code === "UPLOADS_OPEN") return t("uploads.tooMany");
    if (err.code === "ADDON_TOO_LARGE") return t("uploads.addonTooLarge");
    if (err.code === "SERVER_NOT_STOPPED") return t("uploads.mustBeStopped");
    if (err.code === "SERVER_HAS_WORLD") return t("uploads.serverHasWorld");
    if (err.code === "NO_WORLD") return t("uploads.noWorld");
    if (err.code === "ZIP_OVERLAP") return t("uploads.zipOverlap");
    if (err.code === "WORLD_RATIO") return t("uploads.worldRatio");
    if (err.code === "NO_ROOM") return t("uploads.noRoom");
    return err.message;
  }
  return fallback;
}

/**
 * Uploads a file in pieces to the given chunk endpoint, then calls the
 * finalize endpoint.  Returns the finalize response as { status, body }.
 *
 * @param file          The File (or Blob) to upload
 * @param chunkUrl      POST endpoint that receives each piece
 * @param finalizeUrl   POST endpoint called after all pieces are uploaded
 * @param finalizeBody  Extra fields merged into the finalize JSON body
 * @param onProgress    Progress callback invoked while pieces are sent
 */
export async function uploadChunked(
  file: File,
  chunkUrl: string,
  finalizeUrl: string,
  finalizeBody: Record<string, unknown>,
  onProgress: (p: UploadProgress) => void,
): Promise<{ status: number; body: string }> {
  const uploadId = crypto.randomUUID();

  await sendInPieces(file, { url: chunkUrl, method: "POST", uploadId }, { onProgress });
  onProgress({ loaded: file.size, total: file.size, percent: 100 });

  const res = await fetch(finalizeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uploadId, filename: file.name, ...finalizeBody }),
  });

  return { status: res.status, body: await res.text() };
}
