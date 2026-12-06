import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { publicKeyOf, signBytes, verifyBytes } from "@/host/protocol/keys";

// The panel's own key pair: made the first time a node needs it, kept in the
// database with the private key sealed under JWT_SECRET (both travel when the
// panel moves), and never made on an installation without nodes.

let mongo: MongoMemoryServer;
let identity: typeof import("@/lib/nodes/identity");
let PanelIdentityModel: typeof import("@/lib/db/models/panel-identity").PanelIdentityModel;

const SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = SECRET;
  await (await import("@/lib/db/connection")).connectDB();
  identity = await import("@/lib/nodes/identity");
  PanelIdentityModel = (await import("@/lib/db/models/panel-identity")).PanelIdentityModel;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  process.env.JWT_SECRET = SECRET;
  identity.forgetPanelIdentity();
  await PanelIdentityModel.deleteMany({});
});

describe("the panel's identity", () => {
  it("is not there until something asks for it", async () => {
    expect(await identity.peekPanelIdentity()).toBeNull();
    expect(await PanelIdentityModel.countDocuments()).toBe(0);
  });

  it("is made once, even when asked for many times at once", async () => {
    const all = await Promise.all(Array.from({ length: 8 }, () => identity.getPanelIdentity()));
    expect(new Set(all.map((i) => i.publicKey)).size).toBe(1);
    expect(await PanelIdentityModel.countDocuments()).toBe(1);
    expect(all[0].generation).toBe(1);
    expect(all[0].panelId).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("keeps its key across a restart, and the key signs what its public half verifies", async () => {
    const first = await identity.getPanelIdentity();
    identity.forgetPanelIdentity();
    const again = await identity.getPanelIdentity();

    expect(again.publicKey).toBe(first.publicKey);
    const bytes = new Uint8Array([1, 2, 3]);
    expect(verifyBytes(first.publicKey, bytes, signBytes(again.privateKey, bytes))).toBe(true);
  });

  it("stores no private key in the clear", async () => {
    const made = await identity.getPanelIdentity();
    const doc = await PanelIdentityModel.findOne().lean();
    const stored = JSON.stringify(doc);
    expect(stored).not.toContain("PRIVATE KEY");
    expect(stored).not.toContain(made.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"));
    expect(publicKeyOf(made.privateKey.export({ format: "pem", type: "pkcs8" }).toString())).toBe(made.publicKey);
  });

  it("refuses a sealed key whose tag or IV is not of the full length", async () => {
    await identity.getPanelIdentity();
    const doc = (await PanelIdentityModel.findOne().lean())!;
    const [iv, tag, body] = doc.sealedPrivateKey.split(".");
    const cut = (part: string, bytes: number) => Buffer.from(part, "base64url").subarray(0, bytes).toString("base64url");

    for (const sealed of [`${iv}.${cut(tag, 4)}.${body}`, `${iv}.${cut(tag, 12)}.${body}`, `${cut(iv, 8)}.${tag}.${body}`]) {
      await PanelIdentityModel.updateOne({}, { sealedPrivateKey: sealed });
      identity.forgetPanelIdentity();
      await expect(identity.getPanelIdentity(), sealed.slice(0, 40)).rejects.toThrow(/cannot be read/);
    }
  });

  it("cannot be read with another JWT_SECRET", async () => {
    await identity.getPanelIdentity();
    identity.forgetPanelIdentity();
    process.env.JWT_SECRET = "another-secret-that-is-also-long-enough-for-hmac";
    await expect(identity.getPanelIdentity()).rejects.toThrow(/JWT_SECRET/);
    expect(await PanelIdentityModel.countDocuments()).toBe(1);
  });
});
