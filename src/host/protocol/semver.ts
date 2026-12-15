/**
 * The order of two versions, as semver has it: which runner is newer. Pure:
 * the servers runner, the CloudNet runner with its root helper, and the
 * panel compare with it.
 */

const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,64}))?$/;
/** One part of a pre-release: a number without leading zeros, or letters, digits and dashes. */
const NUMERIC = /^(?:0|[1-9]\d*)$/;
const WORD = /^[0-9A-Za-z-]+$/;

/** Two numbers of any length, given as digits without leading zeros. */
function compareDigits(a: string, b: string): number {
  if (a.length !== b.length) return Math.sign(a.length - b.length);
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Two pre-releases as semver orders them: part by part, numbers as numbers
 * and below words, words by their characters, and a shorter list below a
 * longer one that starts the same. Null when either is not a pre-release.
 */
function comparePrerelease(a: string, b: string): number | null {
  const x = a.split(".");
  const y = b.split(".");
  const valid = (part: string) => WORD.test(part) && (!/^\d+$/.test(part) || NUMERIC.test(part));
  if (!x.every(valid) || !y.every(valid)) return null;
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = NUMERIC.test(x[i]);
    const q = NUMERIC.test(y[i]);
    if (p && q) {
      const d = compareDigits(x[i], y[i]);
      if (d !== 0) return d;
    } else if (p !== q) {
      return p ? -1 : 1;
    } else if (x[i] !== y[i]) {
      return x[i] < y[i] ? -1 : 1;
    }
  }
  return Math.sign(x.length - y.length);
}

/**
 * Compares two versions as semver does (major.minor.patch, a pre-release
 * below its release, pre-releases part by part); null when either is not
 * one. Build metadata (`+…`) is not taken.
 */
export function compareVersions(a: string, b: string): number | null {
  const x = VERSION.exec(a);
  const y = VERSION.exec(b);
  if (!x || !y) return null;
  if (x[4] !== undefined && comparePrerelease(x[4], x[4]) === null) return null;
  if (y[4] !== undefined && comparePrerelease(y[4], y[4]) === null) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return Math.sign(d);
  }
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1;
  if (y[4] === undefined) return -1;
  return comparePrerelease(x[4], y[4]);
}
