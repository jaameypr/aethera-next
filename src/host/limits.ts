/**
 * How much the host hands over in one piece. What is larger is refused, or
 * cut and said so, instead of being held in memory whole.
 */

/** A file read or written as text (the file manager's editor). */
export const TEXT_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** An upload that arrives in pieces, when AETHERA_MAX_UPLOAD_BYTES does not say otherwise. */
export const UPLOAD_MAX_BYTES_DEFAULT = 20 * 1024 * 1024 * 1024;

/** The most an upload that arrives in pieces may hold: AETHERA_MAX_UPLOAD_BYTES, or 20 GiB. */
export function uploadMaxBytes(): number {
  const value = Number(process.env.AETHERA_MAX_UPLOAD_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : UPLOAD_MAX_BYTES_DEFAULT;
}

/** How long an upload that is not finished, or a file waiting for its server, is kept. */
export const STAGED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
