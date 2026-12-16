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
   * Whether the panel keeps the upload: whole, for another finish (its
   * hand-overs ended in errors another finish may mend, as often as one is
   * tried, see finishAgain); or what arrived of it, to go on with (its disk
   * is full, see sendInPieces).
   */
  readonly kept: boolean;
  /** For a piece refused with what arrived kept: how many bytes of the upload the panel has. */
  readonly keptBytes?: number;

  constructor(
    kind: UploadFailure,
    message: string = kind,
    status?: number,
    code?: string,
    more: { limit?: number; fromPanel?: boolean; kept?: boolean; keptBytes?: number } = {},
  ) {
    super(message);
    this.name = "UploadError";
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.limit = more.limit;
    this.fromPanel = more.fromPanel ?? true;
    this.kept = more.kept ?? false;
    this.keptBytes = more.keptBytes;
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
  /**
   * Where an upload the panel kept a part of goes on (UploadError.keptBytes):
   * a piece at 0 begins it anew. One the panel does not have any more starts
   * again.
   */
  from?: number;
}

type PieceResult =
  | { type: "ok"; size?: number }
  | { type: "offset"; size: number }
  /** `status`: the 5xx it was answered with; none when no answer came. */
  | { type: "retry"; status?: number }
  | { type: "refused"; error: UploadError };

/** What an upload given up after its tries says, in English; the page says it in its user's language. */
const GAVE_UP_TEXT = "The upload's pieces did not get through";

/** The panel's code for a piece it could not write: a disk of its own is full. */
const DISK_FULL = "DISK_FULL";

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
      } else if (xhr.status === 507 && body.code === DISK_FULL) {
        // The panel's disk: no wait of ours frees it. What arrived stays, for the user to go on with.
        const { message, limit, fromPanel } = refusal(xhr.status, body);
        const error = new UploadError("refused", message, xhr.status, DISK_FULL, { limit, fromPanel, kept: true, keptBytes: offset });
        resolve({ type: "refused", error });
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
 * answers decides where to go on. A panel whose disk is full refuses it at
 * once, and keeps what arrived (UploadError.kept): it is gone on with under
 * the same id, from UploadError.keptBytes.
 */
export async function sendInPieces(
  file: Blob,
  target: UploadTarget,
  options: SendOptions = {},
): Promise<void> {
  const { onProgress, signal } = options;
  const waitMs = options.waitMs ?? defaultWaitMs;
  const total = file.size;
  let offset = options.from !== undefined && options.from < total ? options.from : 0;
  /** Going on with one the panel kept, and no piece of it answered yet. */
  let goingOn = offset > 0;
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

    if (result.type === "refused") {
      // Swept from the panel since: it starts again.
      if (goingOn && result.error.code === "NOT_FOUND") {
        goingOn = false;
        offset = 0;
        continue;
      }
      throw result.error;
    }
    if (result.type !== "retry") goingOn = false;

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
  ["USER_FILES_LIMIT", "uploads.userFilesLimit"],
  ["IDENTIFIER_TAKEN", "uploads.identifierTaken"],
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

/** What the panel keeps of an upload that stopped at a full disk, by the chunk endpoint it went to. */
interface KeptChunks {
  uploadId: string;
  /** Which file it is of: chosen again, it is another object of the same name, size and date. */
  file: string;
  bytes: number;
  size: number;
  /** Has the panel let go of it. */
  letGo: () => Promise<unknown>;
  /** Lets go of it as the page is left: the file goes with the page. */
  onLeave: () => void;
}
const kept = new Map<string, KeptChunks>();

const fileKey = (file: File) => [file.name, file.size, file.lastModified].join("/");

function takeKept(chunkUrl: string): KeptChunks | undefined {
  const found = kept.get(chunkUrl);
  if (found) {
    kept.delete(chunkUrl);
    window.removeEventListener("pagehide", found.onLeave);
  }
  return found;
}

/** The size of the file of which the panel keeps a part that went to `chunkUrl` (see uploadChunked); 0 for none. */
export function keptChunks(chunkUrl: string): number {
  return kept.get(chunkUrl)?.size ?? 0;
}

/** Has the panel let go of what it keeps of an upload to `chunkUrl`: the user will not go on with it. */
export function discardChunks(chunkUrl: string): void {
  void takeKept(chunkUrl)?.letGo();
}

/**
 * Uploads a file in pieces to the given chunk endpoint, then calls the
 * finalize endpoint.  Returns the finalize response as { status, body }.
 *
 * With `cancelUrl`, an upload that is not finished lets go of what the panel
 * staged of it: a DELETE there (with X-Upload-Id) when its pieces or its
 * finalize fail, and when the tab goes away before it is finished.
 *
 * One that stopped at the panel's full disk (UploadError.kept) is kept as far
 * as it arrived: sent again, the same file goes on from there. So is a whole
 * one whose finalize is refused with a code of `keepOn`: what another
 * finalizeBody can mend, and nothing of the file is sent again. Another file
 * sent to the same endpoint, discardChunks and leaving the page let go of it.
 *
 * With `signal`, the pieces stop when it aborts, as a cancelled error; a
 * finalize that is on its way is not taken back. With `finalizeAgain`, for a
 * panel that answers the same finalize asked for again with the same result,
 * one that got no answer or a 5xx is tried again after a wait, as a piece is.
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
  options: {
    cancelUrl?: string;
    signal?: AbortSignal;
    finalizeAgain?: boolean;
    keepOn?: readonly string[];
    waitMs?: (attempt: number) => number;
  } = {},
): Promise<{ status: number; body: string }> {
  const { cancelUrl, signal, finalizeAgain = false, keepOn = [], waitMs = defaultWaitMs } = options;
  const before = takeKept(chunkUrl);
  const goOn = before?.file === fileKey(file) ? before : undefined;
  // Let go of before this one starts: what it took counts against the user until then.
  if (before && !goOn) await before.letGo();

  const uploadId = goOn?.uploadId ?? crypto.randomUUID();
  const cancel = async () => {
    if (cancelUrl) {
      await fetch(cancelUrl, { method: "DELETE", headers: { "X-Upload-Id": uploadId }, keepalive: true }).catch(() => {});
    }
  };
  const keep = (bytes: number) => {
    const onLeave = () => discardChunks(chunkUrl);
    kept.set(chunkUrl, { uploadId, file: fileKey(file), bytes, size: file.size, letGo: cancel, onLeave });
    window.addEventListener("pagehide", onLeave);
  };
  if (cancelUrl) window.addEventListener("pagehide", cancel);

  try {
    try {
      const whole = goOn !== undefined && goOn.bytes > 0 && goOn.bytes === file.size;
      if (!whole) await sendInPieces(file, { url: chunkUrl, method: "POST", uploadId }, {
        onProgress,
        from: goOn?.bytes,
        signal,
        waitMs,
      });
    } catch (err) {
      if (err instanceof UploadError && err.kept) keep(err.keptBytes ?? 0);
      else void cancel();
      throw err;
    }
    onProgress({ loaded: file.size, total: file.size, percent: 100 });

    for (let failures = 1; ; failures++) {
      let res: Response | null = null;
      try {
        res = await fetch(finalizeUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ uploadId, filename: file.name, ...finalizeBody }),
        });
        if (!finalizeAgain || res.status < 500) {
          const answer = { status: res.status, body: await res.text() };
          if (!res.ok) {
            if (keepOn.includes(finishRefusal(answer.status, answer.body).code ?? "")) keep(file.size);
            else void cancel();
          }
          return answer;
        }
      } catch (err) {
        if (!finalizeAgain) {
          // The import may have started: then the panel refuses the DELETE.
          void cancel();
          throw err;
        }
      }
      if (failures >= TRIES_WITHOUT_PROGRESS) {
        void cancel();
        throw new UploadError("gaveUp", GAVE_UP_TEXT, res?.status);
      }
      await wait(waitMs(failures - 1));
    }
  } finally {
    if (cancelUrl) window.removeEventListener("pagehide", cancel);
  }
}
