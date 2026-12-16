import net from "node:net";
import { HostError, type HostErrorCode } from "../../errors";
import { parseFolderList, parseLinksFound, type FolderList, type LinksFound, type TemplateAt } from "../../protocol/cloudnet-files";
import { fitsShape } from "../../protocol/json-shape";
import { BodyFailed, ConnectionBroken, Incoming, sendBody, write } from "./frames";
import { FILES_ANSWER_MAX, FILES_ANSWER_SHAPE, FILES_SAID_MAX, filesRequestLine, READ_TEXT_MAX, type FilesRequest } from "./request";
import type { Measured } from "./operations";
import type { TarLimits } from "./tar";
import { Gathered } from "../gathered";
import { Turns } from "../turns";

/**
 * How the runner reaches the files helper: one connection per request, to a
 * socket only its user may open. What comes back is checked like anything a
 * plugin says (the helper runs as their user): a list field by field, sizes
 * and counts as numbers, bytes up to what was asked for.
 */

export const FILES_SOCKET = "/run/aethera-cloudnet-files.sock";

/** The most a request takes when no file moves; the panel waits 90 s. */
export const FILES_ASK_MAX_MS = 60_000;
/** A remove goes file by file; the panel waits 11 min. */
export const FILES_REMOVE_MAX_MS = 10 * 60_000;
/** The most the helper takes to go through a whole folder. */
const WALK_MAX_MS = 60 * 60_000;
/** The most a file or an archive takes to the helper, at the panel's or a browser's pace. */
const BODY_MAX_MS = 12 * 60 * 60_000;
/** The helper says every few seconds that it is at work (frames.ts): quiet for this long, it hangs. */
const SILENCE_MAX_MS = 30_000;

/**
 * Connections at once; the socket takes 16. The runner moves 6 files and
 * makes 2 backups at once, so a folder is still listed meanwhile.
 */
const AT_ONCE = 12;
/** Lists among them: the one request that may be answered with a long line. */
const LISTS_AT_ONCE = 2;
/** How long a request waits for its turn: the panel waits 90 s for what is asked then. */
const TURN_MAX_MS = 20_000;
const RETRIES = 2;
const RETRY_PAUSE_MS = 1000;

const CODES = new Set<HostErrorCode>([
  "REFUSED",
  "NOT_FOUND",
  "TOO_LARGE",
  "LINK_REFUSED",
  "NOT_ALL_REMOVED",
  "FILE_EXISTS",
  "FILE_CHANGED",
  "BACKUP_BUSY",
  "NO_DISK_ROOM",
]);

function refused(code: unknown, message: unknown): Error {
  const said = typeof message === "string" && message !== "" ? message.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?").slice(0, 400) : "It failed";
  if (typeof code === "string" && CODES.has(code as HostErrorCode)) return new HostError(code as HostErrorCode, said);
  return new Error(said);
}

function unreachable(message: string): HostError {
  return new HostError("HELPER_UNREACHABLE", `The files helper of this node could not be asked: ${message}`);
}

const MISSING_TEXT = "This node was installed before the panel could reach its services' files: update it by hand with its install script";

/** A whole number the helper said, or its answer is none. */
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw unreachable("its answer is none");
  return value;
}

interface Connection {
  socket: net.Socket;
  incoming: Incoming;
  close(): void;
}

export class FilesClient {
  private readonly connections = new Turns(AT_ONCE);
  private readonly lists = new Turns(LISTS_AT_ONCE);

  constructor(
    private readonly options: { socketPath?: string; signal?: AbortSignal; turnMaxMs?: number; silenceMaxMs?: number } = {},
  ) {}

  private get silenceMaxMs(): number {
    return this.options.silenceMaxMs ?? SILENCE_MAX_MS;
  }

  /** One of these turns, once there is one; whoever holds them may not let go: said, so that nobody waits for good. */
  private async turn(turns: Turns): Promise<() => void> {
    const end = await turns.take(this.options.turnMaxMs ?? TURN_MAX_MS);
    if (end) return end;
    throw new HostError("HELPER_BUSY", "This node's files helper is busy with other requests, so nothing was asked of it; try again shortly");
  }

  private async connect(): Promise<net.Socket> {
    const socketPath = this.options.socketPath ?? (process.env.AETHERA_CLOUDNET_FILES_SOCKET || FILES_SOCKET);
    for (let tries = 0; ; tries++) {
      try {
        return await new Promise<net.Socket>((resolve, reject) => {
          const socket = net.createConnection(socketPath);
          socket.once("connect", () => {
            socket.off("error", reject);
            // What goes wrong later is told by whatever reads or writes then.
            socket.on("error", () => {});
            resolve(socket);
          });
          socket.once("error", reject);
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "error";
        if ((code === "ENOENT" || code === "ECONNREFUSED") && tries < RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
          continue;
        }
        if (code === "ENOENT") throw new HostError("FILES_HELPER_MISSING", MISSING_TEXT);
        throw unreachable(code);
      }
    }
  }

  /** A turn and a connection; `close` gives both back. */
  private async begin(): Promise<Connection> {
    if (this.options.signal?.aborted) throw unreachable("the runner stops");
    const release = await this.turn(this.connections);
    let socket: net.Socket;
    try {
      socket = await this.connect();
    } catch (err) {
      release();
      throw err;
    }
    const stop = () => socket.destroy();
    this.options.signal?.addEventListener("abort", stop, { once: true });
    // However little it says at a time: nothing holds a connection for good.
    const longest = setTimeout(stop, BODY_MAX_MS);
    longest.unref();
    let closed = false;
    return {
      socket,
      incoming: new Incoming(socket, this.silenceMaxMs),
      close: () => {
        if (closed) return;
        closed = true;
        clearTimeout(longest);
        this.options.signal?.removeEventListener("abort", stop);
        socket.destroy();
        release();
      },
    };
  }

  /** The helper's next line that is an answer, as an object that says it went well: `waitMs` in all, and never silent for long. */
  private async answer(c: Connection, waitMs: number, max = FILES_SAID_MAX): Promise<Record<string, unknown>> {
    const until = Date.now() + waitMs;
    for (;;) {
      let value: unknown;
      try {
        const left = until - Date.now();
        if (left <= 0) throw new ConnectionBroken(`It took more than ${Math.round(waitMs / 1000)} s`);
        const line = await c.incoming.line(max, Math.min(left, this.silenceMaxMs));
        value = fitsShape(line, FILES_ANSWER_SHAPE) ? JSON.parse(line) : null;
      } catch (err) {
        throw unreachable(err instanceof ConnectionBroken ? err.message : "its answer is none");
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw unreachable("its answer is none");
      const answer = value as Record<string, unknown>;
      if (answer.alive === true) continue;
      if (answer.ok !== true) throw refused(answer.code, answer.message);
      return answer;
    }
  }

  private async ask(r: FilesRequest, waitMs: number, max?: number): Promise<Record<string, unknown>> {
    const c = await this.begin();
    try {
      await this.say(c, r);
      return await this.answer(c, waitMs, max);
    } finally {
      c.close();
    }
  }

  private async say(c: Connection, r: FilesRequest): Promise<void> {
    await write(c.socket, filesRequestLine(r)).catch((err: Error) => {
      throw unreachable(err.message);
    });
  }

  /** A request whose body is `source`: sent once the helper is ready for it, and no further than it wants it. */
  private async send(r: FilesRequest, source: AsyncIterable<Uint8Array>): Promise<Record<string, unknown>> {
    const c = await this.begin();
    try {
      await this.say(c, r);
      const first = await this.answer(c, WALK_MAX_MS);
      if (first.go !== true) throw unreachable("its answer is none");
      const last = this.answer(c, BODY_MAX_MS);
      const sent = sendBody(c.socket, source, (err) => ({ code: "FAILED", message: err instanceof Error ? err.message : String(err) }));
      // The helper may refuse in the middle (a full disk): then the rest is not sent.
      const outcome = await Promise.race([
        sent.then(
          () => null,
          (err: unknown) => ({ err }),
        ),
        last.then(
          () => null,
          () => null,
        ),
      ]);
      // The source's own failure says more than what the helper makes of it; a broken connection says less.
      if (outcome && !(outcome.err instanceof ConnectionBroken)) {
        last.catch(() => {});
        throw outcome.err;
      }
      sent.catch(() => {});
      return await last;
    } finally {
      c.close();
    }
  }

  /**
   * A request answered with a body. `close` must be called whatever becomes
   * of it: ending `bytes` does nothing while nobody has read from it yet,
   * and the connection would be taken for good.
   */
  private async receive<T>(
    r: FilesRequest,
    read: (answer: Record<string, unknown>) => T,
  ): Promise<T & { bytes: AsyncGenerator<Buffer, Record<string, unknown>>; close: () => void }> {
    const c = await this.begin();
    try {
      await this.say(c, r);
      const answer = read(await this.answer(c, WALK_MAX_MS));
      const bytes = (async function* () {
        try {
          return yield* c.incoming.body();
        } catch (err) {
          if (err instanceof BodyFailed) throw refused(err.code, err.message);
          if (err instanceof ConnectionBroken) throw unreachable(err.message);
          throw err;
        } finally {
          c.close();
        }
      })();
      return { ...answer, bytes, close: c.close };
    } catch (err) {
      c.close();
      throw err;
    }
  }

  async list(service: string, path: string[]): Promise<FolderList> {
    const end = await this.turn(this.lists);
    try {
      const answer = await this.ask({ op: "list", service, path }, FILES_ASK_MAX_MS, FILES_ANSWER_MAX);
      return parseFolderList({ entries: answer.entries, truncated: answer.truncated });
    } finally {
      end();
    }
  }

  /** The links of a template: see ServiceFiles.links. */
  async links(at: TemplateAt): Promise<LinksFound> {
    const answer = await this.ask({ op: "links", ...at }, FILES_ASK_MAX_MS);
    return parseLinksFound({ links: answer.links, whole: answer.whole });
  }

  /** A file of at most READ_TEXT_MAX bytes, whole. */
  async readText(service: string, path: string[]): Promise<Buffer> {
    const { bytes, close } = await this.receive({ op: "read", service, path, text: true }, () => ({}));
    const text = new Gathered(READ_TEXT_MAX);
    try {
      for await (const part of bytes) {
        if (!text.add(part)) throw new HostError("TOO_LARGE", "The file is larger than the editor takes");
      }
    } finally {
      close();
    }
    return text.bytes();
  }

  /** A file as it is, with the size it has now: its bytes are exactly that many, or the stream fails. */
  read(service: string, path: string[]) {
    return this.receive({ op: "read", service, path, text: false }, (answer) => ({ size: count(answer.size) }));
  }

  async write(service: string, path: string[], data: AsyncIterable<Uint8Array>, seen?: string): Promise<void> {
    await this.send({ op: "write", service, path, ...(seen !== undefined ? { seen } : {}) }, data);
  }

  async mkdir(service: string, path: string[]): Promise<void> {
    await this.ask({ op: "mkdir", service, path }, FILES_ASK_MAX_MS);
  }

  async rename(service: string, path: string[], to: string[]): Promise<void> {
    await this.ask({ op: "rename", service, path, to }, FILES_ASK_MAX_MS);
  }

  async remove(service: string, path: string[]): Promise<void> {
    await this.ask({ op: "remove", service, path }, FILES_REMOVE_MAX_MS);
  }

  async measure(service: string): Promise<Measured> {
    const answer = await this.ask({ op: "measure", service }, WALK_MAX_MS);
    return { entries: count(answer.entries), bytes: count(answer.bytes) };
  }

  /** What the disk of the service's folder has free, in bytes. */
  async free(service: string): Promise<number> {
    return count((await this.ask({ op: "free", service }, FILES_ASK_MAX_MS)).free);
  }

  /** How many processes still work in the service's folder. */
  async working(service: string): Promise<number> {
    return count((await this.ask({ op: "working", service }, FILES_ASK_MAX_MS)).processes);
  }

  /** The folder as a tar; what the stream returns at its end says how much was left out of it. */
  pack(service: string, path: string[], backup: boolean) {
    return this.receive({ op: "pack", service, path, backup }, () => ({}));
  }

  async unpack(service: string, backup: string, limits: TarLimits, data: AsyncIterable<Uint8Array>): Promise<void> {
    await this.send({ op: "unpack", service, backup, limits }, data);
  }

  async swap(service: string, backup: string): Promise<void> {
    await this.ask({ op: "swap", service, backup }, FILES_ASK_MAX_MS);
  }

  async swapBack(service: string, backup: string): Promise<void> {
    await this.ask({ op: "swapBack", service, backup }, FILES_ASK_MAX_MS);
  }

  async settle(service: string, backup: string): Promise<void> {
    await this.ask({ op: "settle", service, backup }, FILES_ASK_MAX_MS);
  }

  async clear(): Promise<void> {
    await this.ask({ op: "clear" }, WALK_MAX_MS);
  }
}
