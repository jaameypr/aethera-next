import { createHash } from "node:crypto";

/**
 * Bytes as text, for keys, signatures and tokens on the wire: base64url
 * without padding. Read strictly: anything else is refused, never guessed.
 */

const B64URL = /^[A-Za-z0-9_-]*$/;

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/** Throws for text that is not base64url, or decodes to other text than it was. */
export function fromB64url(text: string): Buffer {
  if (typeof text !== "string" || !B64URL.test(text) || text.length % 4 === 1) {
    throw new Error("Not base64url");
  }
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) throw new Error("Not base64url");
  return bytes;
}

export function sha256(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
