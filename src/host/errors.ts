/**
 * What a host call fails with when the failure is the host's to name.
 *
 * The local host lets Docker's and Node's own errors through as they are, so
 * the panel's rules keep reading the same `statusCode` and `code` they always
 * have. A host that is reached over a connection has only these.
 */
export type HostErrorCode =
  /** The host could not be asked at all. Says nothing about the server. */
  | "HOST_UNREACHABLE"
  /** A path that would leave the server's folder, or the backup folder. */
  | "OUTSIDE_SERVER_DIR"
  /** A file name that is not a single path segment. */
  | "INVALID_NAME"
  /** A server reference whose parts cannot name a folder. */
  | "INVALID_SERVER_REF"
  | "NOT_FOUND"
  /** The container a call names is not there (any more). */
  | "CONTAINER_NOT_FOUND"
  /** More than may be taken in one piece, or in one upload. */
  | "TOO_LARGE"
  /**
   * An argument the host does not take: a container that is no server's, a
   * value outside its range, a name of the wrong kind (see guard).
   */
  | "REFUSED";

/**
 * What a refusal names besides its code, for a page that says it in its
 * user's language. Only the code and the text travel from a node to the
 * panel: a node's refusal arrives without these.
 */
export interface HostErrorDetail {
  /** What the refusal is, where its code says too little (NO_DISK_ROOM for a REFUSED). */
  reason?: string;
  /** The limit the refusal names, in bytes. */
  limit?: number;
}

export class HostError extends Error {
  readonly code: HostErrorCode;
  // Declared only: an error without them has no such properties at all.
  declare readonly reason?: string;
  declare readonly limit?: number;

  constructor(code: HostErrorCode, message: string, detail: HostErrorDetail = {}) {
    super(message);
    this.name = "HostError";
    this.code = code;
    if (detail.reason !== undefined) this.reason = detail.reason;
    if (detail.limit !== undefined) this.limit = detail.limit;
  }
}

export function isHostError(err: unknown): err is HostError {
  return err instanceof HostError;
}

/** The `code` an error carries, if any. */
export function errorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

/** True for "this container does not exist", false for every other failure. */
export function isContainerNotFound(err: unknown): boolean {
  const e = err as {
    statusCode?: number;
    code?: string;
    cause?: { statusCode?: number };
  } | null;
  return (
    e?.statusCode === 404 ||
    e?.cause?.statusCode === 404 ||
    e?.code === "CONTAINER_NOT_FOUND"
  );
}

/**
 * A piece of an upload was sent for a place other than where the file stands
 * (it was sent again, or one before it is missing). `size` is what the file
 * has. It lives here so the panel can name it without the host code that
 * throws it.
 */
export class UploadOffsetError extends Error {
  constructor(readonly size: number) {
    super(`The upload stands at ${size} bytes`);
    this.name = "UploadOffsetError";
  }
}

/**
 * A user has as many uploads open as they may have. It lives here for the same
 * reason as UploadOffsetError.
 */
export class TooManyUploadsError extends Error {
  constructor(readonly maxOpen: number) {
    super(`You have ${maxOpen} uploads open already; wait until one has finished`);
    this.name = "TooManyUploadsError";
  }
}

/**
 * A backup job that failed for what it was given, not for the disk or the
 * system: a world zip that holds no world or cannot be read as a zip. Another
 * run with the same input fails the same way. It lives here so the panel can
 * name it without the host code that throws it. `code`, where there is one,
 * names the refusal for the browser (NO_WORLD, ZIP_OVERLAP, WORLD_RATIO,
 * ZIP_ENTRIES, ZIP_TOO_LARGE, ZIP_SIZE_MISMATCH, ZIP_UNREADABLE), and `limit`
 * the bytes it names (ZIP_TOO_LARGE).
 */
export class JobInputError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly limit?: number,
  ) {
    super(message);
    this.name = "JobInputError";
  }
}
