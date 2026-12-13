/**
 * How a size is said in a text: in binary units, never as a raw count of
 * bytes ("20 GiB", not 21474836480 bytes). A refusal of the host's and the
 * page that says it in the user's language name a limit alike. No imports:
 * it is bundled into the panel, its pages, the node runner and the backup
 * worker.
 */

const UNITS = ["KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * `bytes` as a size to read: below 1 KiB in bytes, above that in the largest
 * unit it fills, to one decimal place.
 */
export function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  let value = bytes / 1024;
  let unit = 0;
  // Rounded first: 1023.96 KiB is said as 1 MiB, not as 1024 KiB.
  while (unit < UNITS.length - 1 && Math.round(value * 10) / 10 >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${Math.round(value * 10) / 10} ${UNITS[unit]}`;
}
