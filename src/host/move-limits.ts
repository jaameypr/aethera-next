import { HostError } from "./errors";
import { tarBytesAtMost } from "./paths";
import { TRANSFER_MAX_BYTES } from "./protocol/messages";

/**
 * What a host takes of a server's folder that arrives for a move: as much as
 * the source's listing said, and no more. A node's runner checks it in its
 * guard (guard.ts) before its host is asked; the local host checks it again
 * in its own receive, as the panel's own machine is the target of a move
 * without a guard in front of it.
 */

/** Entries a server's folder that is moved may hold. */
export const MOVE_MAX_ENTRIES = 10_000_000;

function refuse(message: string): never {
  throw new HostError("REFUSED", message);
}

function whole(value: unknown, max: number, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    refuse(`${what} is not a whole number from 0 to ${max}`);
  }
  return value;
}

function plainObject(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse(`${what} is not an object`);
  return value as Record<string, unknown>;
}

/** What a move's source listed: how many entries, how many bytes in its files; exactly these two. */
export function moveExpect(value: unknown): { entries: number; bytes: number } {
  const o = plainObject(value, "What is expected");
  if (Object.keys(o).some((key) => key !== "entries" && key !== "bytes")) refuse("What is expected says more than two counts");
  return {
    entries: whole(o.entries, MOVE_MAX_ENTRIES, "A number of entries"),
    bytes: whole(o.bytes, TRANSFER_MAX_BYTES, "A number of bytes"),
  };
}

/** The options of a receive: what is expected, and whose transfer it is; nothing else. */
export function receiveExpect(options: unknown): { entries: number; bytes: number } {
  const o = plainObject(options, "The options");
  if (Object.keys(o).some((key) => key !== "expect" && key !== "by")) refuse("Options a receive does not take");
  return moveExpect(o.expect);
}

/**
 * The stream, passed on until it has brought more than a tar of the folder
 * the source listed can be (tarBytesAtMost); then it fails with TOO_LARGE.
 * Nothing of it is read before its reader asks: a receive that is refused
 * before it reads (no room on the disk) lets go of it unread.
 */
export function cappedToTar(
  stream: ReadableStream<Uint8Array>,
  expect: { entries: number; bytes: number },
): ReadableStream<Uint8Array> {
  const max = tarBytesAtMost(expect);
  let seen = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= stream.getReader();
        const { done, value } = await reader.read();
        if (done) return controller.close();
        seen += value.byteLength;
        if (seen > max) {
          controller.error(new HostError("TOO_LARGE", `The server's folder takes at most ${max} bytes`));
          await reader.cancel().catch(() => {});
          return;
        }
        controller.enqueue(value);
      },
      async cancel(reason) {
        await (reader ? reader.cancel(reason) : stream.cancel(reason)).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}
