/**
 * What the node console shows (#57): CloudNet's lines, which hold text of
 * players, plugins and templates, made plain text of a bounded length before
 * they leave the server; and what is new in a window of log lines.
 *
 * Pure, and it imports nothing: the console's page uses it as well.
 */

/** Characters of a line that is shown, at most; a longer one ends in an ellipsis. */
export const CONSOLE_LINE_MAX = 4096;
/** Lines of an answer, or of the log's window, at most. */
export const CONSOLE_LINES_MAX = 512;

// What a string sequence may hold: any character but a control one (a tab is
// fine). So each scan ends at the next escape, and a line of nothing but
// escapes is read once.
const STRING_SEQUENCE =
  /(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[^\u0000-\u0008\u000a-\u001f\u007f-\u009f]*(?:\u0007|\u001b\\|\u009c)/g;
const CONTROL_SEQUENCE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
/** Everything that is not a visible character, but for a tab; line and paragraph separators too. */
const INVISIBLE = /(?!\t)[\p{C}\p{Zl}\p{Zp}]/gu;

/** A line as plain text, however long. */
function plainLine(line: unknown): string {
  if (typeof line !== "string") return "";
  return line.replace(STRING_SEQUENCE, "").replace(CONTROL_SEQUENCE, "").replace(INVISIBLE, "");
}

/** Its first CONSOLE_LINE_MAX characters, the last of them an ellipsis when there are more. */
function shortened(plain: string): string {
  if (plain.length <= CONSOLE_LINE_MAX) return plain;
  // No half of a surrogate pair before the ellipsis.
  return `${plain.slice(0, CONSOLE_LINE_MAX - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

/**
 * A console line as plain text: without escape sequences (colours, titles,
 * links) and without control, format and other invisible characters except a
 * tab, at most CONSOLE_LINE_MAX characters. An escape that never ends is no
 * sequence: only its control character goes, so nobody hides the rest of a
 * line with one. Not a text: an empty line. It is still text, not markup:
 * the page renders it as such.
 */
export function sanitizeConsoleLine(line: unknown): string {
  return shortened(plainLine(line));
}

/**
 * The lines CloudNet answered a command with, as they are shown: the first
 * CONSOLE_LINES_MAX, each as sanitizeConsoleLine makes it. `cut` when that
 * left anything out, so the page can say so.
 */
export function consoleAnswer(lines: readonly unknown[]): { lines: string[]; cut: boolean } {
  const plain = lines.slice(0, CONSOLE_LINES_MAX).map(plainLine);
  return {
    lines: plain.map(shortened),
    cut: lines.length > CONSOLE_LINES_MAX || plain.some((line) => line.length > CONSOLE_LINE_MAX),
  };
}

/**
 * What `next`, the log's window now, has beyond `prev`, the window before:
 * the lines after the longest end of `prev` that `next` starts with. `gap`
 * when the two share nothing: lines in between were missed.
 */
export function newConsoleLines(prev: readonly string[], next: readonly string[]): { added: string[]; gap: boolean } {
  for (let shared = Math.min(prev.length, next.length); shared > 0; shared--) {
    const from = prev.length - shared;
    let same = true;
    for (let i = 0; same && i < shared; i++) same = prev[from + i] === next[i];
    if (same) return { added: next.slice(shared), gap: false };
  }
  return { added: [...next], gap: prev.length > 0 && next.length > 0 };
}
