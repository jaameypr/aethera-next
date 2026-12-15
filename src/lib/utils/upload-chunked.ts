import { sizeText } from "@/host/rules/sizes";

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
  /** The limit in bytes the refusal names, where the panel gave one (TOO_LARGE, ZIP_TOO_LARGE). */
  readonly limit?: number;
  /**
   * Whether the text is the panel's. A refusal without one (a proxy's error
   * page, a job that ended without a text) has an English text of the page's
   * own, which the page says in its user's language instead.
   */
  readonly fromPanel: boolean;
  /**
   * Whether the panel keeps the upload, whole, for another finish: its
   * hand-overs ended in errors another finish may mend, as often as one is
   * tried (see finishAgain).
   */
  readonly kept: boolean;

  constructor(
    kind: UploadFailure,
    message: string = kind,
    status?: number,
    code?: string,
    more: { limit?: number; fromPanel?: boolean; kept?: boolean } = {},
  ) {
    super(message);
    this.name = "UploadError";
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.limit = more.limit;
    this.fromPanel = more.fromPanel ?? true;
    this.kept = more.kept ?? false;
  }
}

/** A limit the panel names with a refusal: a whole number of bytes, or nothing. */
export function limitOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The panel's refusal of a request, as an UploadError with its text, code and limit. */
export function refusal(status: number, body: { error?: unknown; code?: unknown; limit?: unknown }): UploadError {
  const fromPanel = typeof body.error === "string";
  const message = fromPanel ? (body.error as string) : `Upload refused (${status})`;
  return new UploadError("refused", message, status, typeof body.code === "string" ? body.code : undefined, {
    limit: limitOf(body.limit),
    fromPanel,
  });
}

/**
 * The refusal of a finish uploadChunked was answered with, from its status
 * and the text of its body: said by uploadErrorText as a piece's refusal is
 * (UPLOADS_OPEN in the user's language).
 */
export function finishRefusal(status: number, body: string): UploadError {
  return refusal(status, parseBody(body));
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
  /** `status`: the 5xx it was answered with; none when no answer came. */
  | { type: "retry"; status?: number }
  | { type: "refused"; error: UploadError };

/** What an upload given up after its tries says, in English; the page says it in its user's language. */
const GAVE_UP_TEXT = "The upload's pieces did not get through";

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

function parseBody(text: string): { error?: unknown; code?: unknown; limit?: unknown; size?: unknown } {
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
        resolve({ type: "retry", status: xhr.status });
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
  /** The status of the last try that was answered with a 5xx; none after one that got no answer. */
  let lastStatus: number | undefined;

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
      lastStatus = undefined;
      report(Math.min(offset, total));
      if (failures >= TRIES_WITHOUT_PROGRESS) throw new UploadError("gaveUp", GAVE_UP_TEXT);
      continue;
    }

    failures++;
    lastStatus = result.status;
    // The status of the last answer goes with it: a proxy's 502 is said in the page's words.
    if (failures >= TRIES_WITHOUT_PROGRESS) throw new UploadError("gaveUp", GAVE_UP_TEXT, lastStatus);
    await wait(waitMs(failures - 1), signal);
  } while (offset < total);
}

/** The panel's codes the page says in words of its own, whatever the panel's text was. */
const CODE_TEXTS: ReadonlyMap<string, string> = new Map([
  ["ADDON_TOO_LARGE", "uploads.addonTooLarge"],
  ["SERVER_NOT_STOPPED", "uploads.mustBeStopped"],
  ["SERVER_HAS_WORLD", "uploads.serverHasWorld"],
  ["NO_WORLD", "uploads.noWorld"],
  ["ZIP_OVERLAP", "uploads.zipOverlap"],
  ["WORLD_RATIO", "uploads.worldRatio"],
  ["NO_ROOM", "uploads.noRoom"],
  ["WORLD_UNKNOWN", "uploads.worldUnknown"],
  ["ROOM_UNKNOWN", "uploads.roomUnknown"],
  ["NO_DISK_ROOM", "uploads.noDiskRoom"],
  ["NODE_NO_DISK_ROOM", "uploads.nodeNoDiskRoom"],
  ["DISK_FULL", "uploads.diskFull"],
  ["UPLOADS_PROMISED", "uploads.promised"],
  ["ZIP_ENTRIES", "uploads.zipEntries"],
  ["ZIP_NAMES", "uploads.zipNames"],
  ["ZIP_UNREADABLE", "uploads.zipUnreadable"],
  ["ZIP_SIZE_MISMATCH", "uploads.zipSizeMismatch"],
  ["SERVER_NOT_FOUND", "uploads.serverNotFound"],
  ["SERVER_MOVING", "uploads.serverMoving"],
  ["HOST_UNREACHABLE", "uploads.hostUnreachable"],
  ["NODE_BUSY", "uploads.nodeBusy"],
  ["RESTORE_IN_PROGRESS", "uploads.restoreInProgress"],
  ["INVALID_NAME", "uploads.invalidName"],
  ["OUTSIDE_SERVER_DIR", "uploads.outsideServerDir"],
  ["NOT_A_PLAIN_FILE", "uploads.notAPlainFile"],
  ["MODS_UNSUPPORTED", "uploads.modsUnsupported"],
  ["PLUGINS_UNSUPPORTED", "uploads.pluginsUnsupported"],
  ["ADDON_NAME", "uploads.addonName"],
  ["IMPORT_LIMIT", "uploads.importLimit"],
  ["HAND_OVER_UNKNOWN", "uploads.handOverUnknown"],
  ["UPLOAD_CANCELLED", "uploads.cancelled"],
  ["UPLOAD_DROPPED", "uploads.dropped"],
  // A following of the hand-over that ended before it did (see followJob).
  ["FOLLOW_SIGNED_OUT", "jobFollow.signedOut"],
  ["FOLLOW_FORBIDDEN", "jobFollow.forbidden"],
  ["FOLLOW_NOT_FOUND", "jobFollow.notFound"],
]);

/**
 * The statuses a proxy in front of the panel answers most, said in the page's
 * own words: 413 and 429 as a refusal, 502, 503 and 504 when the tries they
 * answered were given up; and 507, the panel's own while its disk is full.
 */
const STATUS_TEXTS: ReadonlyMap<number, string> = new Map([
  [413, "uploads.proxyTooLarge"],
  [429, "uploads.proxyTooMany"],
  [502, "uploads.proxyBadGateway"],
  [503, "uploads.proxyUnavailable"],
  [504, "uploads.proxyTimeout"],
  [507, "uploads.diskFull"],
]);

/**
 * Text to show for a failed upload: the client's own texts go through i18n,
 * and so does every refusal of the panel's with a code the page has words
 * for. A limit the refusal names is said as a size. A refusal the panel did
 * not word (a proxy's error page) is said by its status. Anything else keeps
 * the panel's text.
 */
export function uploadErrorText(
  err: unknown,
  t: (key: string, vars?: Record<string, string | number>) => string,
  fallback: string,
): string {
  if (err instanceof UploadError) {
    if (err.kind === "gaveUp") {
      // A following of the hand-over that ended at once (signed out, ...): said by its code.
      const coded = err.code !== undefined ? CODE_TEXTS.get(err.code) : undefined;
      if (coded) return t(coded);
      // Given up after a proxy answered 502, 503 or 504 the last time: said by that status.
      const key = err.status !== undefined && err.status > 500 ? STATUS_TEXTS.get(err.status) : undefined;
      return t(key ?? "uploads.gaveUp");
    }
    if (err.kind === "cancelled") return t("uploads.cancelled");
    if (err.status === 429 && err.code === "UPLOADS_OPEN") return t("uploads.tooMany");
    const { code, limit } = err;
    if (code !== undefined) {
      const key = CODE_TEXTS.get(code);
      if (key) return t(key);
      // A zip's text names its limit already; the page says it in its words only with the limit.
      if (code === "ZIP_TOO_LARGE" && limit !== undefined) return t("uploads.zipTooLarge", { size: sizeText(limit) });
      // A node's refusal through a runner of before comes without the limit it names.
      if (code === "TOO_LARGE") {
        return limit !== undefined ? t("uploads.fileTooLarge", { size: sizeText(limit) }) : t("uploads.fileTooLargeForHost");
      }
    }
    if (!err.fromPanel) {
      if (err.status === undefined) return t("uploads.refused");
      const key = STATUS_TEXTS.get(err.status);
      return key ? t(key) : t("uploads.refusedStatus", { status: err.status });
    }
    return err.message;
  }
  return fallback;
}

/**
 * Uploads a file in pieces to the given chunk endpoint, then calls the
 * finalize endpoint.  Returns the finalize response as { status, body }.
 *
 * With `cancelUrl`, an upload that is not finished lets go of what the panel
 * staged of it: a DELETE there (with X-Upload-Id) when its pieces or its
 * finalize fail, and when the tab goes away before it is finished.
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
  options: { cancelUrl?: string } = {},
): Promise<{ status: number; body: string }> {
  const uploadId = crypto.randomUUID();
  const { cancelUrl } = options;
  const cancel = () => {
    if (cancelUrl) {
      fetch(cancelUrl, { method: "DELETE", headers: { "X-Upload-Id": uploadId }, keepalive: true }).catch(() => {});
    }
  };
  if (cancelUrl) window.addEventListener("pagehide", cancel);

  try {
    try {
      await sendInPieces(file, { url: chunkUrl, method: "POST", uploadId }, { onProgress });
    } catch (err) {
      cancel();
      throw err;
    }
    onProgress({ loaded: file.size, total: file.size, percent: 100 });

    let res: Response;
    try {
      res = await fetch(finalizeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId, filename: file.name, ...finalizeBody }),
      });
    } catch (err) {
      // The import may have started: then the panel refuses the DELETE.
      cancel();
      throw err;
    }
    if (!res.ok) cancel();
    return { status: res.status, body: await res.text() };
  } finally {
    if (cancelUrl) window.removeEventListener("pagehide", cancel);
  }
}
