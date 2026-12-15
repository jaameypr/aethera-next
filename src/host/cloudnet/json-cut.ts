/**
 * An answer of CloudNet, cut down while it comes in. A plugin decides what
 * its service says of itself (`properties`: any JSON, of any size and depth),
 * and the panel asks for that every few seconds while somebody watches. Read
 * whole and parsed, a few MiB of nested lists take more memory than the
 * runner has. So nothing of it is kept before it is known to go on: what is
 * left out is only counted through, and what goes on has a limit.
 *
 * It reads JSON no more strictly than that needs, and what is left is parsed
 * once at the end: an answer that is not JSON gives "".
 */

/** More than the limit of bytes, or deeper than any answer of CloudNet. */
export class TooLarge extends Error {}

export interface Cut {
  /** The fields left out, wherever they are. */
  without: ReadonlySet<string>;
  /** The fields left out of the answer itself, and of nothing in it. */
  top?: ReadonlySet<string>;
  /** Of an object named `properties`, all that goes on, and only as a text, a number or a word: no list, no object. Not given: it goes on as any other. */
  properties?: ReadonlySet<string>;
  /** Bytes of what goes on, at most. */
  max: number;
}

/** CloudNet's own answers go seven or eight deep. */
export const CUT_DEPTH_MAX = 32;
/** Bytes of one value in `properties`: a Motd of two lines with a colour for each letter fits. */
export const PROPERTY_MAX_BYTES = 8 * 1024;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const isOpening = (c: number) => c === 0x7b || c === 0x5b;
const isClosing = (c: number) => c === 0x7d || c === 0x5d;
const isSpace = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;

/**
 * Where in the JSON the next byte is: before a value, before a field's name,
 * in it, after it, in a text, in a word (a number, true, false, null), after
 * a value, or in a value that does not go on.
 */
type At = "value" | "field" | "name" | "colon" | "text" | "word" | "after" | "skipped";

interface Level {
  object: boolean;
  /** An object named `properties`. */
  properties: boolean;
  /** Something of it went on already. */
  filled: boolean;
}

class NotJson extends Error {}

export class JsonCut {
  private out = Buffer.allocUnsafe(64 * 1024);
  private size = 0;
  private readonly levels: Level[] = [];
  private at: At = "value";
  private escaped = false;
  private broken = false;

  /** The name of the field under way, as it came: between its quotes. */
  private name: Buffer = Buffer.alloc(0);
  private nameText = "";
  /** What has to be whole before it goes on: a name, or a value in `properties`. */
  private readonly held = Buffer.allocUnsafe(PROPERTY_MAX_BYTES);
  private heldSize = 0;
  private holding = false;

  private skipDepth = 0;
  private skipText = false;

  constructor(private readonly cut: Cut) {}

  /** The next piece of the answer. */
  take(piece: Uint8Array): void {
    if (this.broken) return;
    try {
      for (let i = 0; i < piece.length; ) i = this.step(piece, i);
    } catch (err) {
      if (!(err instanceof NotJson)) throw err;
      this.broken = true;
    }
  }

  /** What goes on of it; "" for what was no JSON. */
  end(): string {
    if (this.at === "word") this.ended();
    if (this.broken || this.levels.length > 0 || this.at !== "after") return "";
    const text = this.out.toString("utf-8", 0, this.size);
    try {
      JSON.parse(text);
      return text;
    } catch {
      return "";
    }
  }

  /** Reads on at `i`; the place to go on from. */
  private step(piece: Uint8Array, i: number): number {
    const c = piece[i];
    switch (this.at) {
      case "name":
      case "text": {
        const to = this.textEnd(piece, i);
        const closed = to > 0;
        const until = closed ? to : piece.length;
        if (this.at === "text") {
          this.put(piece, i, until);
          if (closed) this.ended();
        } else {
          this.hold(piece, i, closed ? until - 1 : until);
          if (closed) this.named();
        }
        return until;
      }
      case "word": {
        let to = i;
        while (to < piece.length && !isSpace(piece[to]) && piece[to] !== COMMA && !isClosing(piece[to])) to++;
        this.put(piece, i, to);
        if (to < piece.length) this.ended();
        return to;
      }
      case "skipped":
        return this.skip(piece, i);
    }
    if (isSpace(c)) return i + 1;
    const level = this.levels.at(-1);
    switch (this.at) {
      case "value":
        if (c === 0x5d && level && !level.object) return this.close(c, i);
        return this.value(c, i);
      case "field":
        if (c === 0x7d) return this.close(c, i);
        if (c !== QUOTE) throw new NotJson();
        this.at = "name";
        this.heldSize = 0;
        return i + 1;
      case "colon":
        if (c !== COLON) throw new NotJson();
        this.at = "value";
        return i + 1;
      default:
        if (!level) throw new NotJson();
        if (c !== COMMA) return this.close(c, i);
        this.at = level.object ? "field" : "value";
        return i + 1;
    }
  }

  /** The place after the quote that ends the text, or 0 where this piece ends before it. */
  private textEnd(piece: Uint8Array, from: number): number {
    for (let i = from; i < piece.length; i++) {
      const c = piece[i];
      if (this.escaped) this.escaped = false;
      else if (c === BACKSLASH) this.escaped = true;
      else if (c === QUOTE) return i + 1;
    }
    return 0;
  }

  /** A field's name is whole. One longer than any the panel reads stands for none. */
  private named(): void {
    this.at = "colon";
    this.name = Buffer.from(this.held.subarray(0, Math.min(this.heldSize, PROPERTY_MAX_BYTES)));
    this.nameText = this.name.toString("utf-8");
    if (this.heldSize > PROPERTY_MAX_BYTES || !this.nameText.includes("\\")) return;
    try {
      // A name can be written with escapes, and is the same name.
      this.nameText = JSON.parse(`"${this.nameText}"`) as string;
    } catch {
      throw new NotJson();
    }
  }

  /** A value begins with `c`. */
  private value(c: number, i: number): number {
    const level = this.levels.at(-1);
    const named = level?.object === true;
    const kept = this.cut.properties;
    const properties = named && kept !== undefined && this.nameText === "properties";
    const goesOn =
      !named ||
      (this.heldSize <= PROPERTY_MAX_BYTES &&
        !this.cut.without.has(this.nameText) &&
        !(this.levels.length === 1 && this.cut.top?.has(this.nameText)) &&
        (!level.properties || (kept?.has(this.nameText) && !isOpening(c))) &&
        (!properties || c === 0x7b));
    if (!goesOn) {
      this.at = "skipped";
      this.skipDepth = 0;
      this.skipText = false;
      return i;
    }
    if (isOpening(c)) {
      if (this.levels.length >= CUT_DEPTH_MAX) throw new TooLarge();
      this.begin();
      this.write(c);
      this.levels.push({ object: c === 0x7b, properties, filled: false });
      this.at = c === 0x7b ? "field" : "value";
      return i + 1;
    }
    if (isClosing(c) || c === COMMA || c === COLON) throw new NotJson();
    this.holding = level?.properties === true;
    if (this.holding) this.heldSize = 0;
    else this.begin();
    if (c !== QUOTE) {
      this.at = "word";
      return i;
    }
    this.at = "text";
    this.put(Uint8Array.of(QUOTE), 0, 1);
    return i + 1;
  }

  /** A text or a word is whole. */
  private ended(): void {
    this.at = "after";
    if (this.holding && this.heldSize <= PROPERTY_MAX_BYTES) {
      this.begin();
      this.append(this.held, 0, this.heldSize);
    }
    this.holding = false;
  }

  private close(c: number, i: number): number {
    const level = this.levels.pop();
    if (!level || c !== (level.object ? 0x7d : 0x5d)) throw new NotJson();
    this.write(c);
    this.at = "after";
    return i + 1;
  }

  /** Counts through a value that does not go on: how deep it is costs nothing. */
  private skip(piece: Uint8Array, from: number): number {
    for (let i = from; i < piece.length; i++) {
      if (this.skipText) {
        const to = this.textEnd(piece, i);
        if (!to) return piece.length;
        this.skipText = false;
        if (this.skipDepth === 0) return this.skipped(to);
        i = to - 1;
        continue;
      }
      const c = piece[i];
      if (c === QUOTE) this.skipText = true;
      else if (isOpening(c)) this.skipDepth++;
      else if (isClosing(c)) {
        // A word ends where the object around it does.
        if (this.skipDepth === 0) return this.skipped(i);
        if (--this.skipDepth === 0) return this.skipped(i + 1);
      } else if (this.skipDepth === 0 && (c === COMMA || isSpace(c))) return this.skipped(i);
    }
    return piece.length;
  }

  private skipped(to: number): number {
    this.at = "after";
    return to;
  }

  /** What stands before a value that goes on: the comma, as what was before it may be left out, and its name. */
  private begin(): void {
    const level = this.levels.at(-1);
    if (!level) return;
    if (level.filled) this.write(COMMA);
    level.filled = true;
    if (!level.object) return;
    this.write(QUOTE);
    this.append(this.name, 0, this.name.length);
    this.write(QUOTE);
    this.write(COLON);
  }

  private put(piece: Uint8Array, from: number, to: number): void {
    if (this.holding) this.hold(piece, from, to);
    else this.append(piece, from, to);
  }

  /** Counts on past its limit, and keeps no more. */
  private hold(piece: Uint8Array, from: number, to: number): void {
    if (this.heldSize + to - from <= PROPERTY_MAX_BYTES) this.held.set(piece.subarray(from, to), this.heldSize);
    else this.heldSize = PROPERTY_MAX_BYTES;
    this.heldSize += to - from;
  }

  private append(piece: Uint8Array, from: number, to: number): void {
    this.room(to - from);
    this.out.set(piece.subarray(from, to), this.size);
    this.size += to - from;
  }

  private write(byte: number): void {
    this.room(1);
    this.out[this.size++] = byte;
  }

  private room(more: number): void {
    const needed = this.size + more;
    if (needed > this.cut.max) throw new TooLarge();
    if (needed <= this.out.length) return;
    const larger = Buffer.allocUnsafe(Math.min(this.cut.max, Math.max(needed, 2 * this.out.length)));
    this.out.copy(larger, 0, 0, this.size);
    this.out = larger;
  }
}
