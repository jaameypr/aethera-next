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

export class HostError extends Error {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.name = "HostError";
    this.code = code;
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
