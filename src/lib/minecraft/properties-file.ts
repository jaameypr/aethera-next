/**
 * Reads and changes Java ".properties" text, the format of Minecraft's
 * server.properties.
 *
 * A change touches only the lines of the keys it names. Comments, blank lines,
 * the order of the keys and the line endings stay as they are, so a file that
 * the game, a mod or a person has written is never rewritten wholesale.
 */

/** One key of the file, with its value as the game reads it. */
export interface PropertyEntry {
  key: string;
  value: string;
}

/** One entry, comment or blank line, and the lines of the text it spans. */
interface LogicalLine {
  /** First line of the text it covers */
  start: number;
  /** One past the last line it covers: a value may continue over several */
  end: number;
  /** Set when the line holds a key */
  entry?: PropertyEntry;
}

const BLANK = /[ \t\f]/;

function endsWithContinuation(line: string): boolean {
  let backslashes = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function unescape(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (char !== "\\") {
      out += char;
      continue;
    }

    const next = raw[++i];
    if (next === undefined) break;
    if (next === "u" && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
      i += 4;
    } else if (next === "t") out += "\t";
    else if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "f") out += "\f";
    else out += next;
  }
  return out;
}

function escape(text: string, isKey: boolean): string {
  let out = "";
  let leading = true;
  for (const char of text.split("")) {
    const code = char.charCodeAt(0);
    if (char === " ") {
      // A blank in front of a value would be read as part of the separator.
      out += isKey || leading ? "\\ " : " ";
      continue;
    }
    leading = false;

    if (char === "\\") out += "\\\\";
    else if (char === "\t") out += "\\t";
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\f") out += "\\f";
    else if (char === "=" || char === ":" || char === "#" || char === "!") out += `\\${char}`;
    else if (code < 0x20 || code > 0x7e) {
      // Older Minecraft versions read the file as Latin-1; this form is read
      // correctly by every version, and it is what the game writes itself.
      out += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
    } else out += char;
  }
  return out;
}

function parseEntry(line: string): PropertyEntry {
  let i = 0;
  while (i < line.length && line[i] !== "=" && line[i] !== ":" && !BLANK.test(line[i])) {
    // An escaped separator belongs to the key.
    i += line[i] === "\\" ? 2 : 1;
  }
  const key = line.slice(0, i);

  while (i < line.length && BLANK.test(line[i])) i++;
  if (line[i] === "=" || line[i] === ":") i++;
  while (i < line.length && BLANK.test(line[i])) i++;

  return { key: unescape(key), value: unescape(line.slice(i)) };
}

function scan(lines: string[]): LogicalLine[] {
  const logical: LogicalLine[] = [];

  for (let i = 0; i < lines.length; ) {
    const start = i;
    let line = lines[i++].replace(/^[ \t\f]+/, "");

    if (line === "" || line.startsWith("#") || line.startsWith("!")) {
      logical.push({ start, end: i });
      continue;
    }

    while (endsWithContinuation(line) && i < lines.length) {
      line = line.slice(0, -1) + lines[i++].replace(/^[ \t\f]+/, "");
    }
    logical.push({ start, end: i, entry: parseEntry(line) });
  }

  return logical;
}

/**
 * The keys of the text, in the order of their first appearance. A key that
 * appears more than once has the value of its last line, as the game reads it.
 */
export function parseProperties(text: string): PropertyEntry[] {
  const values = new Map<string, string>();
  for (const { entry } of scan(text.split(/\r?\n/))) {
    if (entry) values.set(entry.key, entry.value);
  }
  return [...values].map(([key, value]) => ({ key, value }));
}

/**
 * Sets the given keys in the text and returns the new text. Keys the text does
 * not have yet are added at its end.
 */
export function patchProperties(text: string, changes: Record<string, string>): string {
  const keys = Object.keys(changes);
  if (keys.length === 0) return text;

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  const written = new Set<string>();

  const lineFor = (key: string) => `${escape(key, true)}=${escape(changes[key], false)}`;

  for (const { start, end, entry } of scan(lines)) {
    if (entry && Object.hasOwn(changes, entry.key)) {
      out.push(lineFor(entry.key));
      written.add(entry.key);
    } else {
      out.push(...lines.slice(start, end));
    }
  }

  const added = keys.filter((key) => !written.has(key));
  if (added.length > 0) {
    // The last element is empty when the text ended with a line break.
    if (out[out.length - 1] === "") out.pop();
    out.push(...added.map(lineFor), "");
  }

  return out.join(eol);
}
