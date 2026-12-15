import { describe, it, expect } from "vitest";
import { b64url } from "@/host/protocol/codec";
import { generateKeyPair, signBytes } from "@/host/protocol/keys";
import { parseEnrollRequest, parseLocalClaim } from "@/host/protocol/messages";
import { localClaimFrom } from "@/host/cloudnet/main";
import {
  isCloudnetLocalPort,
  LOCAL_PROXY_PORT_DEFAULT,
  LOCAL_SERVICE_PORTS_DEFAULT,
  localPortsProblem,
  localProofText,
} from "@/host/rules/local-node";

// The CloudNet node on the panel's own machine (#64): its claim, checked
// field by field, and the ports that are CloudNet's there.

const key = generateKeyPair();
const base = {
  token: b64url(new Uint8Array(32)),
  publicKey: key.publicKey,
  proof: signBytes(key.privateKeyPem, new Uint8Array([1])),
  runnerVersion: "1.4.0",
};
const claim = {
  nonce: b64url(new Uint8Array(32).fill(7)),
  proxyPort: LOCAL_PROXY_PORT_DEFAULT,
  servicePorts: [...LOCAL_SERVICE_PORTS_DEFAULT],
  memoryMaxMb: 4096,
};

describe("a runner that says it is on the panel's machine", () => {
  it("is read from a CloudNet runner, as it was sent", () => {
    expect(parseEnrollRequest({ ...base, role: "cloudnet", local: claim }).local).toEqual(claim);
    const beside = { ...claim, serversNode: "a".repeat(24) };
    expect(parseEnrollRequest({ ...base, role: "cloudnet", local: beside }).local).toEqual(beside);
    expect(parseEnrollRequest({ ...base, role: "cloudnet" })).not.toHaveProperty("local");
  });

  it("local is taken only from a CloudNet runner", () => {
    for (const role of [undefined, "servers"]) {
      expect(() => parseEnrollRequest({ ...base, ...(role ? { role } : {}), local: claim }), String(role)).toThrow(
        /Only a CloudNet node/,
      );
    }
  });

  it.each([
    ["a nonce that is too short", { nonce: "a".repeat(42) }],
    ["a nonce that is no base64url", { nonce: `${"a".repeat(42)}+` }],
    ["no nonce", { nonce: undefined }],
    ["a field it does not know", { host: "panel" }],
    ["99 ports", { servicePorts: [44955, 45053] }],
    ["2001 ports", { servicePorts: [44955, 46955] }],
    ["a range below CloudNet's first port", { servicePorts: [44954, 45954] }],
    ["a range past the last port", { servicePorts: [65000, 65536] }],
    ["a range upside down", { servicePorts: [45954, 44955] }],
    ["a range over WireGuard's port", { servicePorts: [51000, 52000] }],
    ["a range of one", { servicePorts: [44955] }],
    ["a range of three", { servicePorts: [44955, 45000, 45954] }],
    ["a range of texts", { servicePorts: ["44955", "45954"] }],
    ["a proxy inside the range", { proxyPort: 45000 }],
    ["a proxy on CloudNet's node port", { proxyPort: 1410 }],
    ["a proxy on CloudNet's REST port", { proxyPort: 2812 }],
    ["a proxy on WireGuard's port", { proxyPort: 51820 }],
    ["a proxy below 1024", { proxyPort: 1023 }],
    ["too little memory", { memoryMaxMb: 1535 }],
    ["no memory", { memoryMaxMb: undefined }],
    ["a servers node that is no node id", { serversNode: "local" }],
    ["null for the servers node", { serversNode: null }],
  ])("%s is refused", (_what, change) => {
    const local = JSON.parse(JSON.stringify({ ...claim, ...change }));
    expect(() => parseEnrollRequest({ ...base, role: "cloudnet", local })).toThrow();
    expect(() => parseLocalClaim(local)).toThrow();
  });

  it("is read from the environment the install sets, and a broken one stops the enrollment", () => {
    expect(localClaimFrom(undefined)).toBeUndefined();
    expect(localClaimFrom("")).toBeUndefined();
    expect(localClaimFrom(JSON.stringify(claim))).toEqual(claim);
    expect(() => localClaimFrom(`{"nonce":"${claim.nonce}"`)).toThrow("AETHERA_LOCAL_NODE is not JSON");
    expect(() => localClaimFrom(JSON.stringify({ ...claim, proxyPort: 1410 }))).toThrow(/AETHERA_LOCAL_NODE is not a claim/);
    // Neither message holds the proof's nonce.
    for (const raw of [`{"nonce":"${claim.nonce}"`, JSON.stringify({ ...claim, proxyPort: 1410 })]) {
      try {
        localClaimFrom(raw);
      } catch (err) {
        expect(String(err)).not.toContain(claim.nonce);
      }
    }
  });
});

describe("the ports of the node on the panel's machine", () => {
  const ports = { proxyPort: LOCAL_PROXY_PORT_DEFAULT, servicePorts: LOCAL_SERVICE_PORTS_DEFAULT };

  it("takes the default ones", () => {
    expect(localPortsProblem(ports)).toBeNull();
    expect(localPortsProblem({ proxyPort: 25565, servicePorts: [50000, 50099] })).toBeNull();
    expect(localPortsProblem({ proxyPort: 25565, servicePorts: [63536, 65535] })).toBeNull();
  });

  it.each([
    [1410, true, false],
    [2812, true, false],
    [51820, true, true],
    [44950, true, false],
    [44955, true, true],
    [45500, true, true],
    [45954, true, true],
    [44951, false, false],
    [44954, false, false],
    [45955, false, false],
    [25565, false, false],
    [1411, false, false],
  ])("%i: over tcp %s, over udp %s", (port, tcp, udp) => {
    expect(isCloudnetLocalPort(ports, port, "tcp")).toBe(tcp);
    expect(isCloudnetLocalPort(ports, port, "udp")).toBe(udp);
  });

  it("the proof names the nonce and the token, each on its own line", () => {
    expect(localProofText("n", "t")).toBe("aethera-local-node\nn\nt");
  });
});
