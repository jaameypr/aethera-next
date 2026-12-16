import { randomBytes } from "node:crypto";
import http from "node:http";
import type { Writable } from "node:stream";

/**
 * The lines of a WebSocket CloudNet writes a console to (module-rest's
 * service/<name>/liveLog), read and never answered but for its pings.
 *
 * Its own few lines of RFC 6455 instead of Node's WebSocket, because that
 * one gathers a message of any size: a line here is what a plugin prints,
 * and one longer than LINE_MAX is passed over unread.
 */

const LINE_MAX = 16 * 1024;
const OPEN_MAX_MS = 5_000;
/** Pongs not yet taken by the other side: past this, none is added. */
const PONGS_WAITING_MAX_BYTES = 16 * 1024;

const TEXT = 0x1;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;

export interface Following {
  /** CloudNet, or the connection, ended it: lines may be missing from here on. */
  readonly ended: boolean;
  close(): void;
}

/** A frame as a client sends one: masked, and small. */
function frame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | masked.byteLength]), mask, masked]);
}

/** The pong to a ping; none while many wait: an end that pings and reads nothing would have this runner hold all of them. */
export function answerPing(socket: Pick<Writable, "write" | "writableLength">, payload: Buffer): void {
  if (payload.byteLength <= 125 && socket.writableLength < PONGS_WAITING_MAX_BYTES) socket.write(frame(PONG, payload));
}

/** The frames of what CloudNet sends, handed on whole; one with more than LINE_MAX bytes is skipped. */
export class Frames {
  private held: Buffer = Buffer.alloc(0);
  private skip = 0;

  constructor(private readonly onFrame: (opcode: number, payload: Buffer) => void) {}

  /** False for what is no frame of a server's: nothing after it can be read. */
  add(bytes: Buffer): boolean {
    this.held = this.held.byteLength ? Buffer.concat([this.held, bytes]) : bytes;
    for (;;) {
      if (this.skip > 0) {
        const now = Math.min(this.skip, this.held.byteLength);
        this.skip -= now;
        this.held = this.held.subarray(now);
        if (this.skip > 0) return true;
      }
      if (this.held.byteLength < 2) return true;
      const opcode = this.held[0] & 0x0f;
      // Reserved bits, or a mask: not what a server sends without being asked to.
      if (this.held[0] & 0x70 || this.held[1] & 0x80) return false;
      let length = this.held[1];
      let head = 2;
      if (length === 126) {
        if (this.held.byteLength < 4) return true;
        length = this.held.readUInt16BE(2);
        head = 4;
      } else if (length === 127) {
        if (this.held.byteLength < 10) return true;
        const long = this.held.readBigUInt64BE(2);
        if (long > BigInt(Number.MAX_SAFE_INTEGER)) return false;
        length = Number(long);
        head = 10;
      }
      if (length > LINE_MAX) {
        this.held = this.held.subarray(head);
        this.skip = length;
        continue;
      }
      if (this.held.byteLength < head + length) return true;
      const payload = this.held.subarray(head, head + length);
      this.held = this.held.subarray(head + length);
      this.onFrame(opcode, payload);
    }
  }
}

/** Follows `url` (http://127.0.0.1…) until it is closed. null when CloudNet opens no WebSocket there in time. */
export function followLines(url: string, authorization: string, onLine: (line: string) => void): Promise<Following | null> {
  return new Promise((resolve) => {
    const request = http.get(url, {
      headers: {
        authorization,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
      },
      timeout: OPEN_MAX_MS,
    });
    const none = () => {
      request.destroy();
      resolve(null);
    };
    request.once("timeout", none);
    request.once("error", none);
    request.once("response", none);
    request.once("upgrade", (_res, socket, head) => {
      let ended = false;
      const end = () => {
        ended = true;
        socket.destroy();
      };
      const frames = new Frames((opcode, payload) => {
        // A line is one frame: CloudNet does not split them, and a part of one is none.
        if (opcode === TEXT) for (const line of payload.toString("utf-8").split(/\r?\n/)) onLine(line);
        else if (opcode === PING) answerPing(socket, payload);
        else if (opcode === CLOSE) end();
      });
      const take = (bytes: Buffer) => {
        if (!ended && !frames.add(bytes)) end();
      };
      socket.setTimeout(0);
      socket.on("data", take);
      socket.on("error", end);
      socket.on("close", end);
      if (head.byteLength) take(head);
      resolve({
        get ended() {
          return ended;
        },
        close: () => {
          if (!ended) socket.write(frame(CLOSE, Buffer.from([0x03, 0xe8])));
          end();
        },
      });
    });
  });
}
