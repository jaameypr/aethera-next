import {
  NETWORK_DESCRIPTION_MAX,
  NETWORK_KEY,
  NETWORK_KEY_MAX,
  NETWORK_KEY_MIN,
  NETWORK_NAME_MAX,
} from "@/lib/db/models/network";

/**
 * What a network's name, key and description may be (#56, #57).
 *
 * Characters that cannot be seen are refused: control characters, format
 * characters (zero-width ones, and those that turn the direction of the text
 * around), and line and paragraph separators. With them one network could
 * look like another in a list or in the log. A description may have line
 * breaks, and the two joiners (U+200C, U+200D) that some scripts and emoji
 * need to be written at all.
 */

const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const HIDDEN_IN_TEXT = /(?![\n\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export const NAME_RULE = `A network's name has 1 to ${NETWORK_NAME_MAX} characters, none of them a control or an invisible character`;
export const KEY_RULE = `A network's key has ${NETWORK_KEY_MIN} to ${NETWORK_KEY_MAX} lower-case letters and digits, in groups joined by single dashes`;
export const DESCRIPTION_RULE = `A network's description is a text of at most ${NETWORK_DESCRIPTION_MAX} characters, without control or invisible characters other than line breaks`;

/** Whether `key` may name a network: the project key's rule, 2 to 32 characters. */
export function isNetworkKey(key: unknown): key is string {
  return (
    typeof key === "string" && key.length >= NETWORK_KEY_MIN && key.length <= NETWORK_KEY_MAX && NETWORK_KEY.test(key)
  );
}

/** A network's name as it is kept: trimmed, 1 to 40 characters, one line; null for anything else. */
export function networkName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= NETWORK_NAME_MAX && !HIDDEN.test(trimmed) ? trimmed : null;
}

/**
 * A network's description as it is kept: trimmed, its line breaks as "\n",
 * at most 500 characters, "" allowed; null for anything else.
 */
export function networkDescription(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const text = v.replace(/\r\n?/g, "\n").trim();
  return text.length <= NETWORK_DESCRIPTION_MAX && !HIDDEN_IN_TEXT.test(text) ? text : null;
}
