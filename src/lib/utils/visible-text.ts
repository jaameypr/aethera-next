/** Control, format, private-use and unassigned characters, separators, blanks but for the plain space, and whatever is drawn as nothing. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu;

/**
 * `text` with every character that cannot be seen, or that turns the text
 * around, written out as `\u{202e}`. For showing what somebody typed where a
 * reader must be able to trust it; the text itself is kept as it was.
 */
export function visibleText(text: string): string {
  return text.replace(UNSEEN, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
}
