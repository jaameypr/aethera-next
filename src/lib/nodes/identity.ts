import "server-only";

import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { connectDB } from "@/lib/db/connection";
import { PanelIdentityModel, type IPanelIdentity } from "@/lib/db/models/panel-identity";
import { b64url, fromB64url } from "@/host/protocol/codec";
import { generateKeyPair, publicKeyOf } from "@/host/protocol/keys";

/**
 * The panel's key pair and generation (see PanelIdentityModel). Made on
 * first need and then read once per process.
 */
export interface PanelIdentity {
  publicKey: string;
  privateKey: KeyObject;
  generation: number;
  panelId: string;
}

const SALT = "aethera-panel-key";
const INFO = "panel private key v1";

function sealingKey(): Buffer {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET not configured");
  return Buffer.from(hkdfSync("sha256", secret, SALT, INFO, 32));
}

/** AES-256-GCM with a 12-byte IV and a full 16-byte tag, nothing shorter. */
const IV_BYTES = 12;
const TAG_BYTES = 16;

function seal(privateKeyPem: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(), iv, { authTagLength: TAG_BYTES });
  const body = Buffer.concat([cipher.update(privateKeyPem, "utf-8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => b64url(part)).join(".");
}

/**
 * The sealed key does not open with this JWT_SECRET. Said once in the log,
 * with what to do; every request that needs the key then fails without
 * saying it again.
 */
export class PanelKeyUnreadable extends Error {
  constructor() {
    super("The panel's key cannot be read: JWT_SECRET is not the one it was stored with");
    this.name = "PanelKeyUnreadable";
  }
}

declare global {
  var aetheraPanelKeyReported: boolean | undefined;
}

function unreadable(): PanelKeyUnreadable {
  if (!globalThis.aetheraPanelKeyReported) {
    globalThis.aetheraPanelKeyReported = true;
    console.error(
      "[nodes] The panel's key cannot be read with this JWT_SECRET. It was sealed with the JWT_SECRET the panel " +
        "had when its first node was added. No node can connect until that JWT_SECRET is set again.",
    );
  }
  return new PanelKeyUnreadable();
}

function unseal(sealed: string): string {
  try {
    const [iv, tag, body] = sealed.split(".").map(fromB64url);
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || !body) throw new Error("Not a sealed key");
    const decipher = createDecipheriv("aes-256-gcm", sealingKey(), iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf-8");
  } catch {
    throw unreadable();
  }
}

function open(doc: Pick<IPanelIdentity, "publicKey" | "sealedPrivateKey" | "generation" | "panelId">): PanelIdentity {
  const pem = unseal(doc.sealedPrivateKey);
  if (publicKeyOf(pem) !== doc.publicKey) throw new Error("The panel's key pair does not match");
  return {
    publicKey: doc.publicKey,
    privateKey: createPrivateKey(pem),
    generation: doc.generation,
    panelId: doc.panelId,
  };
}

declare global {
  var aetheraPanelIdentity: Promise<PanelIdentity> | undefined;
}

async function load(create: boolean): Promise<PanelIdentity | null> {
  await connectDB();
  const found = await PanelIdentityModel.findOne({ key: "panel" }).lean();
  if (found) return open(found);
  if (!create) return null;

  const pair = generateKeyPair();
  try {
    await PanelIdentityModel.updateOne(
      { key: "panel" },
      {
        $setOnInsert: {
          key: "panel",
          publicKey: pair.publicKey,
          sealedPrivateKey: seal(pair.privateKeyPem),
          generation: 1,
          panelId: b64url(randomBytes(16)),
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
  } catch (err) {
    // Another process made it at the same moment: theirs counts.
    if ((err as { code?: number }).code !== 11000) throw err;
  }
  const made = await PanelIdentityModel.findOne({ key: "panel" }).lean();
  if (!made) throw new Error("The panel's identity could not be stored");
  return open(made);
}

/** The panel's identity, made if there is none yet. */
export function getPanelIdentity(): Promise<PanelIdentity> {
  if (!globalThis.aetheraPanelIdentity) {
    const loading = load(true) as Promise<PanelIdentity>;
    globalThis.aetheraPanelIdentity = loading;
    loading.catch(() => {
      if (globalThis.aetheraPanelIdentity === loading) globalThis.aetheraPanelIdentity = undefined;
    });
  }
  return globalThis.aetheraPanelIdentity;
}

/** The panel's identity if it has one; null on an installation that never had a node. */
export async function peekPanelIdentity(): Promise<PanelIdentity | null> {
  if (globalThis.aetheraPanelIdentity) return globalThis.aetheraPanelIdentity;
  const found = await load(false);
  if (found) globalThis.aetheraPanelIdentity ??= Promise.resolve(found);
  return found;
}

/**
 * A block of `count` order ids for this panel process, from the counter kept
 * with the panel's key: ids grow across restarts, whatever the clock says.
 */
export async function reserveOrderIds(count: number): Promise<{ from: number; to: number }> {
  await connectDB();
  const doc = await PanelIdentityModel.findOneAndUpdate(
    { key: "panel" },
    { $inc: { orderIdsTo: count } },
    { returnDocument: "after" },
  )
    .select("orderIdsTo")
    .lean();
  if (!doc) throw new Error("The panel has no key yet");
  return { from: doc.orderIdsTo - count + 1, to: doc.orderIdsTo };
}

/** Forget what was read (tests; a restore that raised the generation). */
export function forgetPanelIdentity(): void {
  globalThis.aetheraPanelIdentity = undefined;
  globalThis.aetheraPanelKeyReported = undefined;
}
