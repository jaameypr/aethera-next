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
  | "REFUSED"
  /** An order of the other role: a CloudNet runner takes no servers order, and the other way round. */
  | "WRONG_ROLE"
  /** A CloudNet REST call the relay does not make: not one of its allowed (method, path) pairs. */
  | "PATH_REFUSED"
  /** A port no CloudNet node opens: SSH's, CloudNet's own, WireGuard's, or one below 1024. */
  | "RESERVED_PORT"
  /** A port that stays open on a CloudNet node: SSH's, and the proxy's. */
  | "FIXED_PORT"
  /** A port the CloudNet node's helper did not open, so it does not close it. */
  | "NOT_OPENED"
  /** As many ports are open on the CloudNet node as may be. */
  | "TOO_MANY_PORTS"
  /**
   * A port the CloudNet node's owner opened in ufw by hand (a rule for it
   * the panel did not add): the panel neither opens nor closes it.
   */
  | "OPEN_OUTSIDE_PANEL"
  /**
   * A port on the CloudNet node of the panel's own machine (#64): the
   * firewall there is its owner's, so nothing is opened or closed from the
   * panel.
   */
  | "FIREWALL_NOT_OURS"
  /** The root helper of a CloudNet node did not answer. */
  | "HELPER_UNREACHABLE"
  /** The runner's line to the root helper was taken: the order was not sent, so nothing changed. */
  | "HELPER_BUSY"
  /** CloudNet's REST API on the node did not answer. */
  | "CLOUDNET_UNREACHABLE"
  /** CloudNet's REST API did not take the runner's credentials. */
  | "REST_AUTH_FAILED"
  /** A CloudNet node's disk has no room for what an order would write to it. */
  | "NO_DISK_ROOM"
  /** CloudNet stopped in the middle of writing a file of a template: what it had written was removed. */
  | "FILE_CUT_OFF"
  /** A build a CloudNet runner is not replaced with: not signed, not newer, not the one ordered, or one is under way. */
  | "UPDATE_REFUSED"
  // The files and backups of a CloudNet node's static services.
  /** The path is a link, leads through one, or names a pipe or a device: never followed, never opened. */
  | "LINK_REFUSED"
  /** Something has the name already that a folder or a moved file is to get. */
  | "FILE_EXISTS"
  /** A text was to be saved over a file that is another one than it was read from. */
  | "FILE_CHANGED"
  /** A folder was to be removed and something in it could not be: the rest of it may be gone. */
  | "NOT_ALL_REMOVED"
  /** A file opened as text that is none. */
  | "NOT_TEXT"
  /** The disk has no room for it, with a margin left free. */
  | "NO_DISK_ROOM"
  /** Another backup or restore of the service is under way, the backup is being used, or the service still runs. */
  | "BACKUP_BUSY"
  /** The archive on the node is not the one that was made: it is damaged, or somebody changed it. */
  | "BACKUP_CHANGED"
  /** A file of the service is being changed, so no backup of it is restored now. */
  | "FILES_CHANGING"
  /** CloudNet or the runner of the node is being updated: no backup is made or restored meanwhile. */
  | "NODE_UPDATING"
  /** The node has no files helper: it was installed before there was one. */
  | "FILES_HELPER_MISSING"
  /** A cluster's range that holds an address or a network a CloudNet node uses already. */
  | "RANGE_TAKEN";

/** What removing a container only if it is stopped refuses a running one with. */
export const CONTAINER_RUNNING_TEXT = "The container is running: it is not removed";

/**
 * How full a disk is that has no room for something: what would be needed
 * (with the margin that stays free), what is free, and how much of that is
 * promised to others; in bytes, or in inodes (files and folders). For a log:
 * whoever asked is told only that there is no room.
 */
export interface RoomFigures {
  unit: "bytes" | "inodes";
  needed: number;
  free: number;
  promised: number;
}

/**
 * What a refusal names besides its code, for a page that says it in its
 * user's language. A node's refusal arrives with these from a runner that
 * knows them (Order.detail); from one of before, with the code and the text
 * alone.
 */
export interface HostErrorDetail {
  /** What the refusal is, where its code says too little (NO_DISK_ROOM for a REFUSED). From a node: one of rules/host-reasons.ts. */
  reason?: string;
  /** The limit the refusal names, in bytes. */
  limit?: number;
  /** For a NO_DISK_ROOM: the figures, for the log. */
  room?: RoomFigures;
}

export class HostError extends Error {
  readonly code: HostErrorCode;
  // Declared only: an error without them has no such properties at all.
  declare readonly reason?: string;
  declare readonly limit?: number;
  /** Not listed among its properties: nothing that stores or shows an error has the figures of a disk. */
  declare readonly room?: RoomFigures;

  constructor(code: HostErrorCode, message: string, detail: HostErrorDetail = {}) {
    super(message);
    this.name = "HostError";
    this.code = code;
    if (detail.reason !== undefined) this.reason = detail.reason;
    if (detail.limit !== undefined) this.limit = detail.limit;
    if (detail.room !== undefined) Object.defineProperty(this, "room", { value: detail.room, enumerable: false });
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

/** Whether a stop failed only because there was nothing to stop: the container is gone, or not running. */
export function nothingToStop(err: unknown): boolean {
  return isContainerNotFound(err) || errorCode(err) === "CONTAINER_ALREADY_STOPPED";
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

/**
 * What a runner without HELPER_BUSY said for an order it did not send (it used
 * HELPER_UNREACHABLE): the panel reads that text as HELPER_BUSY.
 */
export const HELPER_NOT_SENT_TEXT =
  "The CloudNet helper is still at work on an earlier request, so this one was not sent: try again in a minute";
