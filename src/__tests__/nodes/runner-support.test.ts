import { describe, expect, it, beforeEach } from "vitest";
import { PROTOCOL, PROTOCOL_MIN } from "@/host/protocol/messages";
import {
  forgetRunners,
  imageDigest,
  isServed,
  noteRunner,
  notServedMessage,
  runnerSupport,
  servedNode,
} from "@/lib/nodes/runner-support";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const IMAGE_A = `ghcr.io/jaameypr/aethera-runner:1.3.0@${DIGEST_A}`;
const IMAGE_B = `ghcr.io/jaameypr/aethera-runner:1.3.0@${DIGEST_B}`;

const panel = { version: "1.3.0", image: IMAGE_A };

describe("which runners a panel serves (design 6.13: its own version and the one before)", () => {
  it("serves a runner of its own version and image as current", () => {
    expect(runnerSupport({ version: "1.3.0", protocol: PROTOCOL, image: IMAGE_A }, panel)).toBe("current");
  });

  it("serves a runner of its own version whose image it does not know yet as current", () => {
    expect(runnerSupport({ version: "1.3.0", protocol: PROTOCOL }, panel)).toBe("current");
  });

  it("asks for an update when the runner runs another image than the panel's, at the same version", () => {
    expect(runnerSupport({ version: "1.3.0", protocol: PROTOCOL, image: IMAGE_B }, panel)).toBe("update");
  });

  it("asks for an update for another patch release of the same line", () => {
    expect(runnerSupport({ version: "1.3.1", protocol: PROTOCOL }, panel)).toBe("update");
    expect(runnerSupport({ version: "1.3.0", protocol: PROTOCOL }, { version: "1.3.2", image: null })).toBe("update");
  });

  it("serves the release before, and asks for an update", () => {
    expect(runnerSupport({ version: "1.2.4", protocol: PROTOCOL }, panel)).toBe("update");
    expect(runnerSupport({ version: "1.9.0", protocol: PROTOCOL }, { version: "2.0.0", image: null })).toBe("update");
  });

  it("does not serve a runner two releases behind", () => {
    expect(runnerSupport({ version: "1.1.0", protocol: PROTOCOL }, panel)).toBe("too-old");
    expect(runnerSupport({ version: "0.9.0", protocol: PROTOCOL }, panel)).toBe("too-old");
    expect(runnerSupport({ version: "1.8.0", protocol: PROTOCOL }, { version: "3.0.0", image: null })).toBe("too-old");
  });

  it("does not serve a runner newer than the panel", () => {
    expect(runnerSupport({ version: "1.4.0", protocol: PROTOCOL }, panel)).toBe("too-new");
    expect(runnerSupport({ version: "2.0.0", protocol: PROTOCOL }, panel)).toBe("too-new");
  });

  it("does not serve a runner that speaks an older protocol, whatever its version says", () => {
    // Every runner before this panel's protocol said none: protocol 1.
    expect(PROTOCOL_MIN).toBeGreaterThan(1);
    expect(runnerSupport({ version: "1.3.0", protocol: 1 }, panel)).toBe("too-old");
    expect(runnerSupport({ version: "1.2.0", protocol: PROTOCOL_MIN - 1 }, panel)).toBe("too-old");
  });

  it("does not serve a runner that speaks a newer protocol", () => {
    expect(runnerSupport({ version: "1.3.0", protocol: PROTOCOL + 1 }, panel)).toBe("too-new");
  });

  it("still serves a runner of protocol 2, the one before routing", () => {
    expect(PROTOCOL).toBe(5);
    expect(PROTOCOL_MIN).toBe(2);
    expect(runnerSupport({ version: "1.3.0", protocol: 2 }, panel)).toBe("current");
    expect(isServed(runnerSupport({ version: "1.2.0", protocol: 2 }, panel))).toBe(true);
  });

  it("serves runners of protocol 2, 3, 4 and 5; 6 is too new", () => {
    for (const protocol of [2, 3, 4, 5]) expect(runnerSupport({ version: "1.3.0", protocol }, panel), String(protocol)).toBe("current");
    expect(runnerSupport({ version: "1.3.0", protocol: 6 }, panel)).toBe("too-new");
    expect(runnerSupport({ version: "1.3.0", protocol: 1 }, panel)).toBe("too-old");
  });

  it("goes by the protocol alone when the panel's version is not known (a development build)", () => {
    const dev = { version: "0.0.0", image: null };
    expect(runnerSupport({ version: "1.2.0", protocol: PROTOCOL }, dev)).toBe("current");
    expect(runnerSupport({ version: "0.0.0-dev", protocol: PROTOCOL }, dev)).toBe("current");
    expect(runnerSupport({ version: "1.2.0", protocol: 1 }, dev)).toBe("too-old");
  });

  it("goes by the protocol alone when the runner's version is not one it can read", () => {
    expect(runnerSupport({ version: null, protocol: PROTOCOL }, panel)).toBe("current");
  });

  it("serves current and update, and nothing else", () => {
    expect(isServed("current")).toBe(true);
    expect(isServed("update")).toBe(true);
    expect(isServed("too-old")).toBe(false);
    expect(isServed("too-new")).toBe(false);
  });

  it("reads the digest of a pinned image, and none of anything else", () => {
    expect(imageDigest(IMAGE_A)).toBe(DIGEST_A);
    expect(imageDigest(`registry:5000/aethera-runner@${DIGEST_B}`)).toBe(DIGEST_B);
    expect(imageDigest("ghcr.io/jaameypr/aethera-runner:1.3.0")).toBeNull();
    expect(imageDigest(null)).toBeNull();
  });
});

describe("the runners the panel heard from, per node", () => {
  beforeEach(() => forgetRunners());

  it("serves a node it has not heard from in this process (it cannot be online without a session)", () => {
    expect(servedNode("a".repeat(24))).toBe(true);
  });

  it("does not serve a node whose runner opened its session with an old protocol, and says why", () => {
    const id = "b".repeat(24);
    noteRunner(id, { version: "1.2.0", protocol: 1 });
    expect(servedNode(id)).toBe(false);
    expect(notServedMessage(id)).toMatch(/too old/i);
    noteRunner(id, { version: "1.2.0", protocol: PROTOCOL });
    expect(servedNode(id)).toBe(true);
    expect(notServedMessage(id)).toBeNull();
  });

  it("says a runner newer than the panel needs the panel updated", () => {
    const id = "c".repeat(24);
    noteRunner(id, { version: "1.3.0", protocol: PROTOCOL + 1 });
    expect(notServedMessage(id)).toMatch(/newer than this panel/i);
  });
});
