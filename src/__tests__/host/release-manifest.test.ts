import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  MANIFEST_NAME,
  RELEASE_BASE,
  RELEASE_PUBLIC_KEY_PEM,
  SIGNATURE_NAME,
  cloudnetAsset,
  manifestText,
  parseManifest,
  verifyManifest,
} from "@/host/protocol/release";

// A release of the CloudNet runner: its two executables, and a manifest of
// four lines that names their version and SHA-256, signed with the release
// key. An install checks the signature against the key the panel embeds
// (RELEASE_PUBLIC_KEY_PEM), and both hashes against the panel's own pin.

const REPO = path.resolve(__dirname, "..", "..", "..");
const SHA_A = "a".repeat(64);
const SHA_B = "0123456789abcdef".repeat(4);
const GOOD = `aethera-runner-cloudnet 1\nversion 1.4.0\nsha256 amd64 ${SHA_A}\nsha256 arm64 ${SHA_B}\n`;

function throwaway() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, pem: publicKey.export({ format: "pem", type: "spki" }).toString() };
}

describe("the release's names", () => {
  it("are the assets of a GitHub release of aethera-next", () => {
    expect(RELEASE_BASE).toBe("https://github.com/jaameypr/aethera-next/releases/download");
    expect(cloudnetAsset("amd64")).toBe("aethera-runner-cloudnet-linux-amd64");
    expect(cloudnetAsset("arm64")).toBe("aethera-runner-cloudnet-linux-arm64");
    expect(MANIFEST_NAME).toBe("aethera-runner-cloudnet.manifest");
    expect(SIGNATURE_NAME).toBe("aethera-runner-cloudnet.manifest.sig");
  });
});

describe("the release key", () => {
  it("is an Ed25519 public key in PEM, of three lines, each ending in a line break", () => {
    expect(createPublicKey(RELEASE_PUBLIC_KEY_PEM).asymmetricKeyType).toBe("ed25519");
    expect(RELEASE_PUBLIC_KEY_PEM).toMatch(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/]{59}=\n-----END PUBLIC KEY-----\n$/);
  });

  it("is the owner's key, never a placeholder", () => {
    expect(RELEASE_PUBLIC_KEY_PEM).toBe(
      "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAPOeaIRYm0sNEPk2jSsnTD6mGJ1pTgaF/H4qBfMK+rbk=\n-----END PUBLIC KEY-----\n",
    );
  });

  it("is what the release workflow reads from this file to check its own signature", () => {
    // The very command of the workflow's step, run here.
    const workflow = readFileSync(path.join(REPO, ".github/workflows/release.yml"), "utf-8").replace(/\r\n/g, "\n");
    const line = workflow.split("\n").find((l) => /^\s+node -e '.*release\.ts.*' > release\.pub\.pem$/.test(l));
    expect(line).toBeDefined();
    const script = /node -e '(.*)' > release\.pub\.pem$/.exec(line!)![1];
    const res = spawnSync(process.execPath, ["-e", script], { cwd: REPO });
    expect(res.status, res.stderr.toString()).toBe(0);
    expect(res.stdout.toString()).toBe(RELEASE_PUBLIC_KEY_PEM);
  });
});

describe("a manifest", () => {
  it("is four lines: its kind, the version, and each architecture's SHA-256, in that order", () => {
    expect(manifestText("1.4.0", { amd64: SHA_A, arm64: SHA_B })).toBe(GOOD);
    expect(parseManifest(GOOD)).toEqual({ version: "1.4.0", sha256: { amd64: SHA_A, arm64: SHA_B } });
    expect(parseManifest(GOOD.replace("1.4.0", "1.4.0-rc.1"))).toEqual({
      version: "1.4.0-rc.1",
      sha256: { amd64: SHA_A, arm64: SHA_B },
    });
  });

  it.each([
    ["a fifth line", `${GOOD}sha256 riscv64 ${SHA_A}\n`],
    ["an empty fifth line", `${GOOD}\n`],
    ["no line break at the end", GOOD.slice(0, -1)],
    ["Windows line breaks", GOOD.replace(/\n/g, "\r\n")],
    ["upper-case hex", GOOD.replace(SHA_B, SHA_B.toUpperCase())],
    ["a hash one character short", GOOD.replace(SHA_A, SHA_A.slice(1))],
    ["a missing architecture", GOOD.replace(`sha256 arm64 ${SHA_B}\n`, "")],
    ["an architecture twice", GOOD.replace("sha256 arm64", "sha256 amd64")],
    ["the architectures the other way round", `aethera-runner-cloudnet 1\nversion 1.4.0\nsha256 arm64 ${SHA_B}\nsha256 amd64 ${SHA_A}\n`],
    ["a wrong first line", GOOD.replace("aethera-runner-cloudnet 1", "aethera-runner-cloudnet 2")],
    ["another kind", GOOD.replace("aethera-runner-cloudnet 1", "aethera-runner 1")],
    ["no version", GOOD.replace("version 1.4.0\n", "")],
    ["a version that is no version", GOOD.replace("1.4.0", "1.4")],
    ["a version with a space", GOOD.replace("1.4.0", "1.4.0 x")],
    ["two spaces", GOOD.replace("sha256 amd64 ", "sha256  amd64 ")],
    ["a trailing space", GOOD.replace("version 1.4.0\n", "version 1.4.0 \n")],
    ["nothing", ""],
  ])("refuses %s", (_what, text) => {
    expect(() => parseManifest(text)).toThrow();
  });
});

describe("a manifest's signature", () => {
  it("verifies with the key that made it, and not after one changed byte of the manifest or the signature", () => {
    const { privateKey, pem } = throwaway();
    const signature = sign(null, Buffer.from(GOOD), privateKey);
    expect(signature.length).toBe(64);
    expect(verifyManifest(GOOD, signature, pem)).toBe(true);

    expect(verifyManifest(GOOD.replace("1.4.0", "1.4.1"), signature, pem)).toBe(false);
    const flipped = Buffer.from(signature);
    flipped[10] ^= 1;
    expect(verifyManifest(GOOD, flipped, pem)).toBe(false);
  });

  it("does not verify with another key, or a key that is not Ed25519", () => {
    const { privateKey } = throwaway();
    const signature = sign(null, Buffer.from(GOOD), privateKey);
    expect(verifyManifest(GOOD, signature, throwaway().pem)).toBe(false);
    expect(verifyManifest(GOOD, signature, RELEASE_PUBLIC_KEY_PEM)).toBe(false);
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(verifyManifest(GOOD, signature, ec)).toBe(false);
    expect(verifyManifest(GOOD, signature, "not a key")).toBe(false);
  });

  it("is exactly 64 bytes: a longer or shorter one is refused", () => {
    const { privateKey, pem } = throwaway();
    const signature = sign(null, Buffer.from(GOOD), privateKey);
    expect(verifyManifest(GOOD, Buffer.concat([signature, Buffer.from([0])]), pem)).toBe(false);
    expect(verifyManifest(GOOD, signature.subarray(0, 63), pem)).toBe(false);
    expect(verifyManifest(GOOD, Buffer.alloc(0), pem)).toBe(false);
  });
});
