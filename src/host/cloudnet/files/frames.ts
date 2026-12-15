import type { Readable, Writable } from "node:stream";
import { Gathered } from "../gathered";

/**
 * What runner and files helper say on their socket. A line is one JSON
 * object. A body is pieces, each with its length in front (4 bytes), then a
 * length of 0 and one line more that says how it ended: so a file whose
 * reading failed half way, or a connection that broke, is never taken for a
 * whole one.
 *
 * While the helper is at work and has nothing else to say it says that it
 * is, every ALIVE_EVERY_MS: a line {"alive":true} before its answer, the
 * length ALIVE in a body. So one that hangs (a plugin, which is the same
 * user, may stop its process) is noticed in seconds, however long a large
 * folder may take.
 *
 * The runner takes the helper's side of it for hostile: the helper runs as
 * `cloudnet`, as the plugins do, and one of them may have taken it over.
 */

/** One piece of a body, at most. */
export const FRAME_MAX = 1024 * 1024;
/** How often the helper says that it is still at work. */
export const ALIVE_EVERY_MS = 5_000;
/** In place of a piece's length: nothing follows it. */
const ALIVE = 0xffff_ffff;
/** The line after a body. */
const END_LINE_MAX = 4096;

/** The connection ended, said nothing for too long, or said something else than agreed. */
export class ConnectionBroken extends Error {}

/** The other side could not read on what it was sending; its reason, as it said it. */
export class BodyFailed extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface BodyEnd {
  ok: boolean;
  code?: string;
  message?: string;
  [more: string]: unknown;
}

export class Incoming {
  private readonly pieces: AsyncIterator<Buffer | string>;
  private held: Buffer = Buffer.alloc(0);

  constructor(
    input: Readable,
    /** The longest the other side may say nothing. */
    private readonly idleMs: number,
  ) {
    this.pieces = input[Symbol.asyncIterator]();
  }

  private async more(waitMs: number, tooLate: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConnectionBroken(tooLate)), waitMs);
    });
    try {
      const { done, value } = await Promise.race([this.pieces.next(), late]);
      if (done) return false;
      const piece = typeof value === "string" ? Buffer.from(value) : value;
      this.held = this.held.byteLength ? Buffer.concat([this.held, piece]) : piece;
      return true;
    } catch (err) {
      if (err instanceof ConnectionBroken) throw err;
      throw new ConnectionBroken(`The connection broke (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The next line, of at most `max` bytes, and whole within `waitMs`: with a
   * limit for the silence alone, a byte now and then would hold it for good.
   */
  async line(max: number, waitMs = this.idleMs): Promise<string> {
    const until = performance.now() + waitMs;
    const late = `No whole line came within ${Math.round(waitMs / 1000)} s`;
    const line = new Gathered(max);
    for (;;) {
      const at = this.held.indexOf(0x0a);
      if (!line.add(at < 0 ? this.held : this.held.subarray(0, at))) throw new ConnectionBroken(`A line of more than ${max} bytes`);
      this.held = this.held.subarray(at < 0 ? this.held.byteLength : at + 1);
      if (at >= 0) return line.bytes().toString("utf-8");
      const left = until - performance.now();
      if (left <= 0) throw new ConnectionBroken(late);
      if (!(await this.more(left, late))) throw new ConnectionBroken("The connection ended before a line did");
    }
  }

  /** Few bytes only: what is there is copied with each piece that comes. */
  private async exactly(length: 4): Promise<Buffer> {
    while (this.held.byteLength < length) {
      if (!(await this.more(this.idleMs, this.silent()))) throw new ConnectionBroken("The connection ended in the middle of a file");
    }
    const bytes = this.held.subarray(0, length);
    this.held = this.held.subarray(length);
    return bytes;
  }

  private silent(): string {
    return `Nothing came for ${Math.round(this.idleMs / 1000)} s`;
  }

  /**
   * The pieces of a body, and then the line it ended with. Fails with
   * BodyFailed when the other side said it could not send all of it.
   */
  async *body(): AsyncGenerator<Buffer, BodyEnd> {
    for (;;) {
      const length = (await this.exactly(4)).readUInt32BE(0);
      if (length === ALIVE) continue;
      if (length > FRAME_MAX) throw new ConnectionBroken("A piece larger than a piece may be");
      if (length === 0) break;
      // Handed on as it comes: a piece is not gathered first.
      for (let left = length; left > 0; ) {
        if (!this.held.byteLength && !(await this.more(this.idleMs, this.silent()))) {
          throw new ConnectionBroken("The connection ended in the middle of a file");
        }
        const part = this.held.subarray(0, left);
        this.held = this.held.subarray(part.byteLength);
        left -= part.byteLength;
        yield part;
      }
    }
    let end: BodyEnd;
    try {
      end = JSON.parse(await this.line(END_LINE_MAX)) as BodyEnd;
    } catch (err) {
      if (err instanceof ConnectionBroken) throw err;
      throw new ConnectionBroken("A body without an end");
    }
    if (end === null || typeof end !== "object" || end.ok !== true) {
      throw new BodyFailed(String(end?.code ?? "FAILED").slice(0, 64), String(end?.message ?? "It failed").slice(0, 400));
    }
    return end;
  }
}

/** Writes `bytes` and waits until there is room for more. Fails once the other side is gone. */
export function write(output: Writable, bytes: Uint8Array | string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (output.destroyed || output.writableEnded) return reject(new ConnectionBroken("The connection is closed"));
    const settle = (err?: Error | null) => {
      output.off("close", closed);
      output.off("error", failed);
      if (err) reject(err);
      else resolve();
    };
    const closed = () => settle(new ConnectionBroken("The connection was closed"));
    const failed = (err: Error) => settle(new ConnectionBroken(`The connection broke (${(err as NodeJS.ErrnoException).code ?? "error"})`));
    output.once("close", closed);
    output.once("error", failed);
    output.write(bytes, (err) => settle(err ? new ConnectionBroken(`The connection broke (${(err as NodeJS.ErrnoException).code ?? "error"})`) : null));
  });
}

export const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/** Runs `say` every `everyMs` until the returned function is called; not while what was said before is still on its way. */
export function whileAtWork(output: Writable, say: () => Uint8Array | string, everyMs: number): () => void {
  const timer = setInterval(() => {
    if (output.writableLength === 0 && !output.destroyed && !output.writableEnded) output.write(say());
  }, everyMs);
  return () => clearInterval(timer);
}

/**
 * Sends `source` as a body. Where it fails, the end says so with what
 * `failure` makes of it, and the call fails with the same error. What the
 * source returns at its end goes into the last line. With `aliveMs`, the
 * other side hears that often that the source is still at work.
 */
export async function sendBody(
  output: Writable,
  source: AsyncIterable<Uint8Array>,
  failure: (err: unknown) => { code: string; message: string },
  aliveMs?: number,
): Promise<void> {
  const pieces = source[Symbol.asyncIterator]();
  const alive = Buffer.alloc(4);
  alive.writeUInt32BE(ALIVE);
  // Each piece is one write, so this never lands inside of one.
  const quiet = aliveMs === undefined ? () => {} : whileAtWork(output, () => alive, aliveMs);
  let more: unknown;
  try {
    for (;;) {
      let next;
      try {
        next = await pieces.next();
      } catch (err) {
        quiet();
        await write(output, Buffer.concat([Buffer.alloc(4), Buffer.from(line({ ok: false, ...failure(err) }))]));
        throw err;
      }
      if (next.done) {
        more = next.value;
        break;
      }
      for (let at = 0; at < next.value.byteLength; at += FRAME_MAX) {
        const piece = next.value.subarray(at, at + FRAME_MAX);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(piece.byteLength);
        await write(output, Buffer.concat([length, piece]));
      }
    }
    quiet();
    await write(output, Buffer.concat([Buffer.alloc(4), Buffer.from(line({ ...(more as object | undefined), ok: true }))]));
  } finally {
    quiet();
    await pieces.return?.();
  }
}
