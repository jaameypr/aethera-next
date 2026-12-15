/**
 * Whether parsing a JSON text costs no more than its sender may make it
 * cost. The text's own length does not say: a list in a list is two bytes of
 * it, and many times that as an object, so a few MiB of them are more than
 * the runner's memory. Asked before JSON.parse, which has no limit of its own.
 */
export interface ShapeLimits {
  /** Lists and objects in each other, at most. */
  depth: number;
  /** Values in all of them together, names of fields not counted. */
  values: number;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

export function fitsShape(json: string, limits: ShapeLimits): boolean {
  let depth = 0;
  // Every value but the first in its list comes after a comma, or opens a list.
  let values = 1;
  for (let i = 0; i < json.length; i++) {
    switch (json.charCodeAt(i)) {
      case QUOTE:
        for (i++; i < json.length && json.charCodeAt(i) !== QUOTE; i++) if (json.charCodeAt(i) === BACKSLASH) i++;
        break;
      case 0x5b: // [
      case 0x7b: // {
        if (++depth > limits.depth || ++values > limits.values) return false;
        break;
      case 0x5d: // ]
      case 0x7d: // }
        depth--;
        break;
      case 0x2c: // ,
        if (++values > limits.values) return false;
        break;
    }
  }
  return true;
}
