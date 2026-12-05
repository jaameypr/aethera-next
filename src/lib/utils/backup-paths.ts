import path from "node:path";

// scripts/backup-worker.js runs outside Next and cannot import this file.
// It carries its own copy of both helpers; keep the two in step.
// src/__tests__/lib/backup-paths.test.ts runs the same cases against both.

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
