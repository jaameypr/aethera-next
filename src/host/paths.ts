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

const OUTSIDE = "Access denied: path is outside the server directory";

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
