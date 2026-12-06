import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { b64url, fromB64url, sha256 } from "./codec";

/**
 * Ed25519 keys, through Node's own crypto only.
 *
 * A public key travels as its 32 raw bytes in base64url; a private key stays
 * where it was made, as PKCS#8 PEM.
 */

export interface KeyPair {
  /** The raw public key, base64url (43 characters). */
  publicKey: string;
  /** PKCS#8 PEM. Never leaves the machine it was made on. */
  privateKeyPem: string;
}

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: rawPublicKey(publicKey),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

function rawPublicKey(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new Error("Not an Ed25519 key");
  return jwk.x;
}

/** The raw public key that belongs to a private key. */
export function publicKeyOf(privateKeyPem: string): string {
  return rawPublicKey(createPublicKey(createPrivateKey(privateKeyPem)));
}

/** True for text that is an Ed25519 public key as it travels. */
export function isPublicKey(text: unknown): text is string {
  try {
    return typeof text === "string" && fromB64url(text).length === 32 && !!publicKeyObject(text);
  } catch {
    return false;
  }
}

function publicKeyObject(raw: string): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw }, format: "jwk" });
}

export function signBytes(privateKey: string | KeyObject, bytes: Uint8Array): string {
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  return b64url(sign(null, bytes, key));
}

/** Whether `signature` is the signature of `bytes` by `publicKey`. False for anything malformed. */
export function verifyBytes(publicKey: string, bytes: Uint8Array, signature: string): boolean {
  try {
    if (fromB64url(publicKey).length !== 32) return false;
    const sig = fromB64url(signature);
    if (sig.length !== 64) return false;
    return verify(null, bytes, publicKeyObject(publicKey), sig);
  } catch {
    return false;
  }
}

/** A short name for a key, shown to people: "SHA256:" and the hash of its raw bytes. */
export function fingerprint(publicKey: string): string {
  return `SHA256:${b64url(sha256(fromB64url(publicKey)))}`;
}
