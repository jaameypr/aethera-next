/**
 * How much the host hands over in one piece. What is larger is refused, or
 * cut and said so, instead of being held in memory whole.
 */

/** A file read or written as text (the file manager's editor). */
export const TEXT_FILE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Characters of one line of a followed log; a longer line is cut and marked.
 * Well above the 16 KB pieces Docker splits a long line into, which are joined.
 */
export const LOG_LINE_MAX_CHARS = 256 * 1024;

/**
 * Entries a file tree holds at most, the levels nearest the top first. What
 * is further is not read at all: a folder may hold more names than fit in
 * memory.
 */
export const FILE_TREE_MAX_ENTRIES = 50_000;

/**
 * The largest add-on (a mod, a plugin, a datapack) the panel takes. One that
 * is uploaded is written as it arrives, on this machine and on a node; a
 * runner from before ADDON_STREAM_PROTOCOL held it whole.
 */
export const ADDON_MAX_BYTES = 128 * 1024 * 1024;

/** Add-ons one list holds at most, switched on and off together. */
export const ADDONS_LIST_MAX = 10_000;

/**
 * About the most JSON a file tree or an add-on list takes: what a node's
 * answer may hold (8 MiB), with room to spare.
 */
export const LISTING_MAX_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export const FILE_TREE_MAX_BYTES = LISTING_MAX_BYTES;

/** File names a description of an archive lists at most. */
export const ANALYSE_MAX_NAMES = 10_000;

/** Lines of a container's log handed out at once, and the number taken when none is given. */
export const LOG_TAIL_MAX_LINES = 5000;
export const LOG_TAIL_DEFAULT_LINES = 200;

/** A number of log lines as a host hands them out: a whole number from 1 to LOG_TAIL_MAX_LINES. */
export function logTailLines(asked: unknown): number {
  if (typeof asked !== "number" || !Number.isFinite(asked)) return LOG_TAIL_DEFAULT_LINES;
  return Math.min(Math.max(Math.floor(asked), 1), LOG_TAIL_MAX_LINES);
}

/** An upload that arrives in pieces, when AETHERA_MAX_UPLOAD_BYTES does not say otherwise. */
export const UPLOAD_MAX_BYTES_DEFAULT = 20 * 1024 * 1024 * 1024;

/** The most an upload that arrives in pieces may hold: AETHERA_MAX_UPLOAD_BYTES, or 20 GiB. */
export function uploadMaxBytes(): number {
  const value = Number(process.env.AETHERA_MAX_UPLOAD_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : UPLOAD_MAX_BYTES_DEFAULT;
}

/**
 * What a download that said no size takes at a time as it arrives, of the
 * disk (its claim) and of its user's import limit: a sixteenth of what an
 * upload may hold, at most 256 MiB.
 */
export function downloadStep(): number {
  return Math.max(1, Math.min(256 * 1024 * 1024, Math.ceil(uploadMaxBytes() / 16)));
}

/**
 * Room that must stay free on a disk besides what is written to it, so the
 * disk the games write to is not filled up: 256 MiB, and 5 % of a large size.
 */
export function receiveMargin(size: number): number {
  return Math.max(256 * 1024 * 1024, Math.ceil(size * 0.05));
}

/**
 * An upload in pieces is open while a piece of it arrived within this time
 * (or while its hand-over runs): it counts among its user's open uploads, and
 * the rest of it as promised on its disk.
 */
export const UPLOAD_IDLE_MS = 30 * 60 * 1000;

/**
 * The longest a promise of room in a claim file holds (local/room-claims):
 * as long as a backup job may run. One whose process has ended goes at once.
 */
export const ROOM_CLAIM_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** How long an upload that is not finished, or a file waiting for its server, is kept. */
export const STAGED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
