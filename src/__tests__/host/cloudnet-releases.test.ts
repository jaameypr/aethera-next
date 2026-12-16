import { describe, it, expect } from "vitest";
import {
  CLOUDNET_CURRENT,
  CLOUDNET_RELEASES,
  cloudnetRelease,
  compareCloudnetVersions,
  parseCloudnetUpdateOrder,
  parseCloudnetUpdateResult,
  parseCloudnetUpdateState,
  placedFiles,
  placedName,
  releaseDigest,
  UPDATE_REASON_MAX,
} from "@/host/protocol/cloudnet-releases";
import { CLOUDNET_FILES, CLOUDNET_VERSION } from "@/lib/nodes/cloudnet-pins";
import { CLOUDNET_ORDERS, ORDER_RESULTS, ordersFor } from "@/host/protocol/messages";

// The CloudNet versions this build supports. The list is all there is: the
// install, the runner and the root helper take a version's files from here,
// by their SHA-256s.

describe("the CloudNet versions this build supports", () => {
  it("each name four files on https, with the SHA-256 of what lies in CloudNet's folder", () => {
    for (const release of CLOUDNET_RELEASES) {
      const placed = placedFiles(release);
      expect(placed.map((f) => f.path)).toEqual(["launcher.jar", "cloudnet.jar", "modules/CloudNet-Rest.jar", "modules/CloudNet-Bridge.jar"]);
      for (const f of placed) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      for (const f of release.files) {
        expect(f.url).toMatch(/^https:\/\//);
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(new Set(placed.map(placedName)).size).toBe(4);
    }
  });

  it("are in order, oldest first, and the last is the install's", () => {
    for (let i = 1; i < CLOUDNET_RELEASES.length; i++) {
      expect(compareCloudnetVersions(CLOUDNET_RELEASES[i - 1].version, CLOUDNET_RELEASES[i].version)).toBe(-1);
    }
    expect(CLOUDNET_VERSION).toBe(CLOUDNET_RELEASES.at(-1)!.version);
    expect(CLOUDNET_FILES).toBe(CLOUDNET_CURRENT.files);
    expect(cloudnetRelease(CLOUDNET_VERSION)).toBe(CLOUDNET_CURRENT);
    expect(cloudnetRelease("4.0.0-RC1")).toBeNull();
  });

  it("have a digest that changes with any file", () => {
    const changed = { ...CLOUDNET_CURRENT, files: CLOUDNET_CURRENT.files.map((f, i) => (i === 1 ? { ...f, sha256: "a".repeat(64) } : f)) };
    expect(releaseDigest(CLOUDNET_CURRENT)).toMatch(/^[0-9a-f]{64}$/);
    expect(releaseDigest(changed)).not.toBe(releaseDigest(CLOUDNET_CURRENT));
    expect(releaseDigest({ ...CLOUDNET_CURRENT, version: "4.0.1" })).not.toBe(releaseDigest(CLOUDNET_CURRENT));
  });
});

describe("the order of CloudNet's versions", () => {
  it.each([
    ["4.0.0-RC9", "4.0.0-RC17", -1],
    ["4.0.0-RC17", "4.0.0-RC17", 0],
    ["4.0.0-RC11", "4.0.0-RC11.2", -1],
    ["4.0.0", "4.0.0-RC17", 1],
    ["4.0.1-RC1", "4.0.0", 1],
    ["4.1.0", "4.0.9", 1],
  ])("%s and %s: %i", (a, b, order) => {
    expect(compareCloudnetVersions(a, b)).toBe(order);
  });

  it.each(["", "4.0", "4.0.0-SNAPSHOT", "4.0.0-RC17x", "v4.0.0", "4.0.0-RC-1"])("says nothing about %j", (odd) => {
    expect(compareCloudnetVersions(odd, "4.0.0")).toBeNull();
    expect(compareCloudnetVersions("4.0.0", odd)).toBeNull();
  });
});

describe("the orders of an update of CloudNet", () => {
  const ORDER = { id: "abcdef0123456789", version: "4.0.0-RC17", digest: "a".repeat(64) };
  const RESULT = { id: ORDER.id, from: "4.0.0-RC16", version: ORDER.version, ok: true, at: "2026-12-15T12:00:00.000Z", started: ["Survival-1"], missing: [] };

  it("are a CloudNet runner's, never a servers runner's", () => {
    for (const type of ["cloudnet.updateCloudnet", "cloudnet.updateState"] as const) {
      expect(CLOUDNET_ORDERS).toContain(type);
      expect(ordersFor("servers").has(type)).toBe(false);
    }
    expect(ORDER_RESULTS["cloudnet.updateState"]).toBe(parseCloudnetUpdateState);
  });

  it("take an id, a version and a digest, and nothing else", () => {
    expect(parseCloudnetUpdateOrder(ORDER)).toEqual(ORDER);
    for (const bad of [
      null,
      { ...ORDER, url: "https://example.com/evil.jar" },
      { ...ORDER, id: "../../etc" },
      { ...ORDER, id: "ab" },
      { ...ORDER, version: "" },
      { ...ORDER, version: "4.0.0\n" },
      { ...ORDER, digest: "A".repeat(64) },
      { id: ORDER.id, version: ORDER.version },
    ]) {
      expect(() => parseCloudnetUpdateOrder(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("a node's answer is checked whole: what it says of an update is bounded text", () => {
    const state = { installed: "4.0.0-RC17", running: { id: ORDER.id, version: ORDER.version, step: "stop" }, last: RESULT };
    expect(parseCloudnetUpdateState(state)).toEqual(state);
    expect(parseCloudnetUpdateState({ installed: "4.0.0-RC17", running: null, last: null })).toEqual({ installed: "4.0.0-RC17", running: null, last: null });
    for (const bad of [
      { ...state, running: { ...state.running, step: "format" } },
      { ...state, extra: 1 },
      { ...state, last: { ...RESULT, ok: false } },
      { ...state, last: { ...RESULT, reason: "why" } },
      { ...state, last: { ...RESULT, ok: false, reason: "x".repeat(UPDATE_REASON_MAX + 1) } },
      { ...state, last: { ...RESULT, started: Array.from({ length: 201 }, () => "a") } },
      { ...state, last: { ...RESULT, started: ["x".repeat(101)] } },
      { ...state, last: { ...RESULT, at: "soon" } },
      { ...state, last: { ...RESULT, unread: false } },
    ]) {
      expect(() => parseCloudnetUpdateState(bad), JSON.stringify(bad).slice(0, 120)).toThrow();
    }
    expect(parseCloudnetUpdateResult({ ...RESULT, ok: false, reason: "it did not answer", back: true })).toMatchObject({ ok: false, back: true });
    expect(parseCloudnetUpdateResult({ ...RESULT, unread: true })).toEqual({ ...RESULT, unread: true });
  });
});
