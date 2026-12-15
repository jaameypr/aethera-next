import path from "node:path";
import { randomUUID } from "node:crypto";
import { HostError } from "./errors";

const FALLBACK_FILENAME = "upload.tar.gz";
const MAX_FILENAME_LENGTH = 150;
const ARCHIVE_EXTENSION = /(\.tar\.gz|\.tgz|\.zip)$/i;

/**
 * Reduce an archive name that came from outside (a request body, a
 * Content-Disposition header) to a plain file name.
 *
 * The name becomes part of a path on disk. Directory parts are dropped, every
 * character outside letters, digits, dot, underscore, dash and space becomes
 * an underscore, and leading dots are removed.
 */
export function sanitizeBackupFilename(input: unknown): string {
  if (typeof input !== "string") return FALLBACK_FILENAME;

  const base = input.replace(/\\/g, "/").split("/").pop() ?? "";
  let name = base
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^[.\s]+/, "")
    .trim();
  if (!name) return FALLBACK_FILENAME;

  if (name.length > MAX_FILENAME_LENGTH) {
    const extension = name.match(ARCHIVE_EXTENSION)?.[0] ?? "";
    const stem = extension ? name.slice(0, -extension.length) : name;
    name = stem.slice(0, MAX_FILENAME_LENGTH - extension.length) + extension;
  }
  return name;
}

/**
 * True when `candidate` is `root` itself or lies below it.
 *
 * A plain `candidate.startsWith(root)` also accepts a sibling whose name only
 * begins the same way ("/srv/smp-test" for the root "/srv/smp").
 */
export function isInsideDir(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

/** What a path outside a server's folder is refused with (OUTSIDE_SERVER_DIR). */
export const OUTSIDE_SERVER_DIR_TEXT = "Access denied: path is outside the server directory";
const OUTSIDE = OUTSIDE_SERVER_DIR_TEXT;

/**
 * Where a path given relative to `root` is on disk.
 *
 * A call names a path relative to a server's folder, never an absolute one.
 * Anything that would end up outside `root` is refused, compared by path
 * segment.
 */
export function resolveInside(root: string, relative: string, message: string = OUTSIDE): string {
  if (typeof relative !== "string" || relative.includes("\0") || path.isAbsolute(relative)) {
    throw new HostError("OUTSIDE_SERVER_DIR", message);
  }
  const resolved = path.resolve(root, relative);
  if (!isInsideDir(root, resolved)) throw new HostError("OUTSIDE_SERVER_DIR", message);
  return resolved;
}

/** True for a name that is exactly one path segment. */
export function isPlainName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !/[/\\\0]/.test(name)
  );
}

const VISIBLE_NAME = /^[^.\\/:*?"<>|\u0000-\u001f][^\\/:*?"<>|\u0000-\u001f]*$/;

/**
 * True for a file or folder name that is not hidden and holds nothing a path
 * could be built from, on any system.
 */
export function isVisibleName(name: unknown): name is string {
  return typeof name === "string" && VISIBLE_NAME.test(name);
}

/** Returns `name` if it is one path segment, refuses it otherwise. */
export function assertPlainName(name: unknown, what = "File name"): string {
  if (!isPlainName(name)) {
    throw new HostError("INVALID_NAME", `${what} must be a plain file name`);
  }
  return name;
}

/**
 * The parts of a server reference become folder and container names. They are
 * checked here, in host code, whoever built the reference.
 */
export function assertServerRef(ref: unknown): asserts ref is {
  id: string;
  projectKey: string;
  identifier: string;
} {
  const r = ref as { id?: unknown; projectKey?: unknown; identifier?: unknown } | null;
  if (
    !r ||
    typeof r !== "object" ||
    !isPlainName(r.id) ||
    !isPlainName(r.projectKey) ||
    !isPlainName(r.identifier) ||
    // No server's folder starts with a dot: those names are the host's own
    // (a folder moved aside is ".orphaned-…").
    r.projectKey.startsWith(".") ||
    r.identifier.startsWith(".")
  ) {
    throw new HostError("INVALID_SERVER_REF", "Not a valid server reference");
  }
}

/**
 * The folder in a host's backup directory where an archive from another host
 * waits while it is restored into a server of this one. Nothing else is kept
 * there: what is older than a day is swept (HostBackups.sweepStaged).
 */
export const RESTORE_COPY_FOLDER = "restores";
const RESTORE_COPY = /^restores\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tar\.gz$/;

/** A place for one copy on its way into a restore, a new one each time. */
export function restoreCopyLocation(): string {
  return `${RESTORE_COPY_FOLDER}/${randomUUID()}.tar.gz`;
}

/** Whether `location` is such a place, exactly as restoreCopyLocation names one. */
export function isRestoreCopyLocation(location: unknown): boolean {
  return typeof location === "string" && RESTORE_COPY.test(location);
}

/**
 * The folder in the backup directory of the panel's machine where imported
 * archives are kept, and where an archive to import waits until it is taken
 * in: an upload in pieces, or a download.
 */
export const IMPORT_FOLDER = "imports";

/**
 * The folder in the panel's data directory where uploads in pieces are kept
 * (local/upload-staging), and the name of one such upload. They are here, not
 * there, so the backup worker can check a name without loading that code.
 */
export const PIECE_UPLOAD_FOLDER = ".uploads-in-pieces";
export const PIECE_UPLOAD_FILE = /^upload-[a-z0-9]{1,64}-[a-f0-9-]{36}\.tmp$/;

/**
 * The folder in the panel's data directory where modpack files arrive in
 * pieces and wait for their server (local/panel-store), under the same names.
 */
export const PACK_UPLOAD_FOLDER = ".mrpack-uploads";

/**
 * The folder in a host's data directory where room is promised that no
 * upload's record says: what a restore unpacks, a converted world, a
 * download (local/room-claims). Every check of room on that host counts it,
 * in the panel's process and in the backup worker's.
 */
export const ROOM_CLAIMS_FOLDER = ".room-claims";

// ---------------------------------------------------------------------------
// A server's folder on its way from one host to another (a move)
// ---------------------------------------------------------------------------

/** The id of a move: the panel's id of its record, 24 hex characters. */
export const MOVE_ID = /^[0-9a-f]{24}$/;
/**
 * The folder a move writes what arrives into, in the data directory:
 * `.aethera-move-<move id>`. No server's folder starts with a dot.
 */
export const STAGING_PREFIX = ".aethera-move-";
/** The folder a move sets the source's folder aside as: `.aethera-left-<move id>`. */
export const ASIDE_PREFIX = ".aethera-left-";
/**
 * The file in a server's folder that says which move the folder is on its
 * way in: `{"move":"<move id>","project":"<project>","identifier":"<identifier>"}`.
 * Written on the source before the folder is listed, it is copied with the
 * folder; a host sets aside or takes out only a folder that carries the
 * move's own.
 */
export const MOVE_MARKER = ".aethera-move";
/** The most a move's mark may hold: it is read from a server's folder, which is not trusted. */
export const MOVE_MARKER_MAX_BYTES = 4 * 1024;
/** Parts a folder's listing names at most: one for each entry at its top. */
export const LISTING_PARTS_MAX = 512;

/** Returns `id` if it is the id of a move, refuses it otherwise. */
export function assertMoveId(id: unknown): string {
  if (typeof id !== "string" || !MOVE_ID.test(id)) throw new HostError("REFUSED", "Not the id of a move");
  return id;
}

/**
 * Returns `name` if it is the name of a server's folder in the data
 * directory: one path segment, not hidden (the host's own folders there,
 * a move's and those moved aside, start with a dot). Refuses it otherwise.
 */
export function assertFolderName(name: unknown): string {
  if (!isPlainName(name) || name.startsWith(".")) throw new HostError("REFUSED", "Not the name of a server's folder");
  return name;
}

/**
 * The most a long header of a move's tar (the names of one entry) holds: two
 * names of 4096 characters, as UTF-8, with room to spare. The tar reader
 * holds a long header whole in memory, so a larger one is refused unread.
 */
export const TAR_LONG_HEADER_MAX_BYTES = 64 * 1024;

/**
 * The most bytes a move's tar of `expect.entries` entries, with
 * `expect.bytes` in their files, can take: for each entry a long header, a
 * header and the padding of both and of its data; then the end. More than
 * that is not the folder the source listed.
 */
export function tarBytesAtMost(expect: { entries: number; bytes: number }): number {
  const block = 512;
  return expect.bytes + expect.entries * (4 * block + TAR_LONG_HEADER_MAX_BYTES) + 4 * block;
}

/** An absolute path (or file: URL) in quotes: everything up to the closing quote, blanks included. */
const QUOTED_PATH = /(['"`])(?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^'"`]*\1/g;
/** A file: URL outside quotes. */
const FILE_URL = /file:\/\/[^\s'"`()]+/g;
/** An absolute path of Unix (two parts at least) or Windows, where a message starts or after a blank, quote, bracket, "=" or ":". */
const ABSOLUTE_PATH = /(^|[\s'"(=:])(?:\/[^\s'"()/:]+(?:\/[^\s'"()]*)+|[A-Za-z]:\\[^\s'"()]*)/g;

/**
 * A message without the absolute paths of the host it may hold (an error of
 * the file system names the file it failed on): each becomes "<path>". A
 * path inside a server's folder, which has no leading slash, stays, and so
 * does a web address.
 */
export function withoutHostPaths(message: string): string {
  return message
    .replace(QUOTED_PATH, (_match, quote: string) => `${quote}<path>${quote}`)
    .replace(FILE_URL, "<path>")
    .replace(ABSOLUTE_PATH, (_match, before: string) => `${before}<path>`);
}
