// The SHA-256 a backup record keeps of its archive, and what is said when an
// archive's bytes are not those it was made of. Shared by the panel's server
// code and its pages, so nothing is imported here.

/** What a copy, a download or a restore fails with when the archive is not the one that was made. */
export const ARCHIVE_CHANGED = "The backup archive is not the one that was made: its checksum differs";

/** The code that goes with ARCHIVE_CHANGED in an answer. */
export const ARCHIVE_CHANGED_CODE = "ARCHIVE_CHANGED";

/** How a record keeps a SHA-256: 64 lowercase hex characters. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Whether `value` is a SHA-256 as a record keeps it. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}
