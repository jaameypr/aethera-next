import { describe, it, expect } from "vitest";
import { generateKeyPair, fingerprint, signBytes, verifyBytes } from "@/host/protocol/keys";
import { b64url, fromB64url } from "@/host/protocol/codec";
import {
  acceptGeneration,
  openAnnouncement,
  openOrder,
  parseAnswer,
  parseCapacity,
  parseEnrollRequest,
  parseSessionRequest,
  parseVersion,
  signAnnouncement,
  signOrder,
  statement,
} from "@/host/protocol/messages";

// What panel and runner say to each other, and how each checks it. The
// panel's orders are signed with its key; a runner opens only what that key
// signed for it.

const NODE = "65f0000000000000000000a1";
const OTHER_NODE = "65f0000000000000000000b2";

describe("keys", () => {
  it("signs and verifies, and refuses a signature over other bytes or by another key", () => {
    const a = generateKeyPair();
    const b = generateKeyPair();
    const bytes = new TextEncoder().encode("hello");
    const sig = signBytes(a.privateKeyPem, bytes);

    expect(verifyBytes(a.publicKey, bytes, sig)).toBe(true);
    expect(verifyBytes(a.publicKey, new TextEncoder().encode("hellO"), sig)).toBe(false);
    expect(verifyBytes(b.publicKey, bytes, sig)).toBe(false);
  });

  it.each(["", "abc", "!!!!", "a".repeat(43), b64url(new Uint8Array(31))])(
    "never throws on a key or signature that is no such thing (%j)",
    (junk) => {
      const a = generateKeyPair();
      const bytes = new Uint8Array([1]);
      expect(verifyBytes(junk, bytes, signBytes(a.privateKeyPem, bytes))).toBe(false);
      expect(verifyBytes(a.publicKey, bytes, junk)).toBe(false);
    },
  );

  it("names a key by a fingerprint that differs between keys", () => {
    const a = generateKeyPair();
    expect(fingerprint(a.publicKey)).toMatch(/^SHA256:[A-Za-z0-9_-]{43}$/);
    expect(fingerprint(a.publicKey)).not.toBe(fingerprint(generateKeyPair().publicKey));
  });

  it("refuses base64 that is not url-safe base64", () => {
    expect(() => fromB64url("a+b/")).toThrow();
    expect([...fromB64url(b64url(new Uint8Array([250, 251])))]).toEqual([250, 251]);
  });
});

describe("orders", () => {
  const panel = generateKeyPair();
  const order = { id: 7, type: "node.capacity", args: {}, nodeId: NODE, generation: 1, issuedAt: 1000, session: "s1" };

  it("opens what the panel signed for this node", () => {
    const envelope = signOrder(panel.privateKeyPem, order);
    expect(openOrder(envelope, panel.publicKey, NODE)).toEqual(order);
  });

  it("refuses an order signed by another key", () => {
    const envelope = signOrder(generateKeyPair().privateKeyPem, order);
    expect(() => openOrder(envelope, panel.publicKey, NODE)).toThrow(/signature/i);
  });

  it("refuses an order changed after it was signed", () => {
    const envelope = signOrder(panel.privateKeyPem, order);
    const changed = { ...order, type: "node.version" };
    expect(() =>
      openOrder({ ...envelope, order: b64url(new TextEncoder().encode(JSON.stringify(changed))) }, panel.publicKey, NODE),
    ).toThrow(/signature/i);
  });

  it("refuses an order the panel signed for another node", () => {
    const envelope = signOrder(panel.privateKeyPem, { ...order, nodeId: OTHER_NODE });
    expect(() => openOrder(envelope, panel.publicKey, NODE)).toThrow(/another node/i);
  });

  it("refuses an order that names no session", () => {
    const { session: _none, ...without } = order;
    const envelope = signOrder(panel.privateKeyPem, without as never);
    expect(() => openOrder(envelope, panel.publicKey, NODE)).toThrow(/not an order/i);
  });

  it("opens one that asks for the detail of a refusal, and refuses one that asks for it in another way", () => {
    const asks = { ...order, detail: true as const };
    expect(openOrder(signOrder(panel.privateKeyPem, asks), panel.publicKey, NODE)).toEqual(asks);
    for (const detail of [false, "true", 1, null, {}]) {
      const envelope = signOrder(panel.privateKeyPem, { ...order, detail } as never);
      expect(() => openOrder(envelope, panel.publicKey, NODE)).toThrow(/not an order/i);
    }
  });

  it.each([null, "x", { order: 1, sig: "a" }, { order: "", sig: "" }])("refuses %j as an envelope", (junk) => {
    expect(() => openOrder(junk as never, panel.publicKey, NODE)).toThrow();
  });
});

describe("the panel's generation", () => {
  it("keeps the highest seen and refuses a lower one", () => {
    expect(acceptGeneration(0, 1)).toEqual({ ok: true, highest: 1 });
    expect(acceptGeneration(3, 3)).toEqual({ ok: true, highest: 3 });
    expect(acceptGeneration(3, 4)).toEqual({ ok: true, highest: 4 });
    expect(acceptGeneration(3, 2)).toEqual({ ok: false, highest: 3 });
    expect(acceptGeneration(3, Number.NaN)).toEqual({ ok: false, highest: 3 });
  });
});

describe("an announcement of a new panel address", () => {
  const panel = generateKeyPair();
  const announcement = { url: "https://new.example.com", generation: 2, issuedAt: 5000 };

  it("is opened when the pinned key signed it", () => {
    expect(openAnnouncement(signAnnouncement(panel.privateKeyPem, announcement), panel.publicKey)).toEqual(
      announcement,
    );
  });

  it("is refused when another key signed it", () => {
    expect(() =>
      openAnnouncement(signAnnouncement(generateKeyPair().privateKeyPem, announcement), panel.publicKey),
    ).toThrow(/signature/i);
  });

  it("is refused for an address that is not https", () => {
    const signed = signAnnouncement(panel.privateKeyPem, { ...announcement, url: "http://plain.example.com" });
    expect(() => openAnnouncement(signed, panel.publicKey)).toThrow(/https/i);
  });
});

describe("statements", () => {
  it("differ by purpose, so a signature for one cannot be used for another", () => {
    const a = statement("session", NODE, "c", 1);
    const b = statement("challenge", NODE, "c", 1);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  it("refuse a part with a line break, which could make two statements read the same", () => {
    expect(() => statement("session", `${NODE}\nx`, "c", 1)).toThrow();
  });
});

describe("what a runner sends", () => {
  const key = generateKeyPair();

  it("takes a well-formed enrollment", () => {
    const body = {
      token: b64url(new Uint8Array(32)),
      publicKey: key.publicKey,
      proof: signBytes(key.privateKeyPem, new Uint8Array([1])),
      runnerVersion: "1.2.0",
    };
    expect(parseEnrollRequest(body)).toMatchObject({ token: body.token, publicKey: key.publicKey });
  });

  it.each([
    ["a token of the wrong length", { token: "abc" }],
    ["a key that is no key", { publicKey: "x".repeat(43) }],
    ["a version that is markup", { runnerVersion: "<script>alert(1)</script>" }],
    ["a version of a megabyte", { runnerVersion: "1.".repeat(500_000) }],
    ["a field it does not know", { extra: 1 }],
  ])("refuses an enrollment with %s", (_what, change) => {
    const body = {
      token: b64url(new Uint8Array(32)),
      publicKey: key.publicKey,
      proof: signBytes(key.privateKeyPem, new Uint8Array([1])),
      runnerVersion: "1.2.0",
      ...change,
    };
    expect(() => parseEnrollRequest(body)).toThrow();
  });

  it("refuses a session request for a node id that is no id", () => {
    expect(() =>
      parseSessionRequest({ nodeId: "../x", challenge: b64url(new Uint8Array(32)), signature: "a", runnerVersion: "1.0.0" }),
    ).toThrow();
  });

  it.each([
    [{ orderId: 0, ok: true }],
    [{ orderId: 1, ok: "yes" }],
    [{ orderId: 1, ok: false, error: { code: "<b>", message: "x" } }],
    [{ orderId: 1, ok: false, error: { code: "FAILED", message: "x".repeat(5000) } }],
  ])("refuses an answer that is not well-formed: %j", (answer) => {
    expect(() => parseAnswer(answer)).toThrow();
  });

  it("keeps only printable text of an answer's error message", () => {
    const answer = parseAnswer({
      orderId: 1,
      ok: false,
      error: { code: "FAILED", message: "line one\nline two\r\u001b[31mred\u0000 \u202eevil\u2028end\u007f" },
    });
    expect(answer.error?.message).toBe("line one line two ?[31mred? ?evil end?");
  });

  it("takes what a refusal names besides its code: a reason, a limit and the figures of a full disk", () => {
    const error = {
      code: "REFUSED",
      message: "Not enough free space",
      reason: "NO_DISK_ROOM",
      limit: 20 * 1024 ** 3,
      room: { unit: "bytes", needed: 5e9, free: 1e9, promised: 2e8 },
    };
    expect(parseAnswer({ orderId: 1, ok: false, error })).toEqual({ orderId: 1, ok: false, error });
    const inodes = { code: "REFUSED", message: "x", room: { unit: "inodes", needed: 2000, free: 10, promised: 0 } };
    expect(parseAnswer({ orderId: 1, ok: false, error: inodes }).error).toEqual(inodes);
    // A runner that names none of it answers as ever.
    expect(parseAnswer({ orderId: 1, ok: false, error: { code: "REFUSED", message: "x" } }).error).toEqual({
      code: "REFUSED",
      message: "x",
    });
  });

  it.each([
    ["a reason that is no name", { reason: "no room" }],
    ["a reason of excessive length", { reason: "A".repeat(200) }],
    ["a reason that is no text", { reason: 5 }],
    ["a limit that is no size", { limit: -1 }],
    ["a limit that is no whole number", { limit: 1.5 }],
    ["a limit that is no number", { limit: "20 GiB" }],
    ["a limit past any number", { limit: 1e300 }],
    ["figures that are no object", { room: 5 }],
    ["figures without a unit", { room: { needed: 1, free: 1, promised: 0 } }],
    ["figures of another unit", { room: { unit: "files", needed: 1, free: 1, promised: 0 } }],
    ["figures below zero", { room: { unit: "bytes", needed: 1, free: -1, promised: 0 } }],
    ["figures with a field more", { room: { unit: "bytes", needed: 1, free: 1, promised: 0, path: "/srv" } }],
    ["a field it does not have", { path: "/srv/aethera" }],
  ])("refuses a refusal with %s", (_what, extra) => {
    expect(() => parseAnswer({ orderId: 1, ok: false, error: { code: "REFUSED", message: "x", ...extra } })).toThrow();
  });

  it("takes a capacity in range and refuses one that is not", () => {
    const capacity = {
      memory: { total: 8e9, free: 4e9 },
      cores: 4,
      disk: { data: { total: 1e11, free: 5e10 }, backup: null },
    };
    expect(parseCapacity(capacity)).toEqual(capacity);
    expect(() => parseCapacity({ ...capacity, cores: -1 })).toThrow();
    expect(() => parseCapacity({ ...capacity, memory: { total: "8e9", free: 1 } })).toThrow();
    expect(() => parseCapacity({ ...capacity, memory: { total: 1, free: 2 } })).toThrow();
    expect(() => parseCapacity({ ...capacity, disk: { data: { total: Infinity, free: 1 }, backup: null } })).toThrow();
  });

  it("takes a version and refuses what is not one", () => {
    expect(parseVersion({ version: "1.2.0-edge.3" })).toEqual({ version: "1.2.0-edge.3" });
    expect(() => parseVersion({ version: "1.2" })).toThrow();
    expect(() => parseVersion({ version: 1 })).toThrow();
  });
});
