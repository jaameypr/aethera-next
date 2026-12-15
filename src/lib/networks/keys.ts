/**
 * What a network's key may be (#57): the one place that rules on it. The
 * record, the service and the browser all ask here.
 *
 * Lower-case letters and digits in groups joined by single dashes, 2 to 32
 * characters, and not a word the pages of /networks use for themselves:
 * `/networks/new` is the wizard, so a network with the key `new` could not be
 * opened.
 */

/** A project key's rule: lower-case letters and digits, in groups joined by single dashes. */
export const NETWORK_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NETWORK_KEY_MIN = 2;
export const NETWORK_KEY_MAX = 32;

/** Keys that are a fixed page under /networks. */
export const RESERVED_NETWORK_KEYS: readonly string[] = ["new"];

export type NetworkKeyProblem = "short" | "long" | "format" | "reserved";

/** Why `key` cannot name a network; null if it can. */
export function networkKeyProblem(key: string): NetworkKeyProblem | null {
  if (key.length < NETWORK_KEY_MIN) return "short";
  if (key.length > NETWORK_KEY_MAX) return "long";
  if (!NETWORK_KEY.test(key)) return "format";
  if (RESERVED_NETWORK_KEYS.includes(key)) return "reserved";
  return null;
}
