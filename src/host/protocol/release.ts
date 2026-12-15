import { createPublicKey, verify } from "node:crypto";
import { fail, object } from "./check";
import { isVersion } from "./messages";

/**
 * A release of the CloudNet runner, as the release workflow publishes it
 * (.github/workflows/release.yml) and an install checks it:
 *
 *   aethera-runner-cloudnet-linux-amd64        the single executables
 *   aethera-runner-cloudnet-linux-arm64
 *   aethera-runner-cloudnet.manifest           four lines (manifestText)
 *   aethera-runner-cloudnet.manifest.sig       the raw 64-byte Ed25519
 *                                              signature over those bytes
 *
 * The manifest is signed, not the executables: OpenSSL 3.0's one-shot
 * Ed25519 (`pkeyutl -rawin`) reads its whole input into memory. The panel
 * image pins the version and both SHA-256s (AETHERA_CLOUDNET_RUNNER), and
 * the install takes an executable only when the signature verifies with
 * RELEASE_PUBLIC_KEY_PEM and the manifest, and the executable's own hash,
 * are the pinned ones.
 *
 * Pure: the panel builds the install with it, and the runner (its update)
 * and its root helper check a manifest with it.
 */

/**
 * The owner's release key. Its private half is the repository secret
 * RUNNER_RELEASE_KEY, which only the release workflow's signing step reads.
 * The workflow reads this key out of this file (a template literal of three
 * lines) to check its own signature before it publishes anything.
 */
export const RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAPOeaIRYm0sNEPk2jSsnTD6mGJ1pTgaF/H4qBfMK+rbk=
-----END PUBLIC KEY-----
`;

/** Where a release's assets are: `${RELEASE_BASE}/v<version>/<asset>`. */
export const RELEASE_BASE = "https://github.com/jaameypr/aethera-next/releases/download";

export type ReleaseArch = "amd64" | "arm64";

/** Node's name of an architecture (process.arch), as a release names it. Throws on any other: no release has an executable for it. */
export function releaseArch(arch: string): ReleaseArch {
  if (arch === "x64") return "amd64";
  if (arch === "arm64") return "arm64";
  throw new Error(`No CloudNet runner is built for ${arch}`);
}

/** The executable of an architecture, as a release names it. */
export function cloudnetAsset(arch: ReleaseArch): string {
  return `aethera-runner-cloudnet-linux-${arch}`;
}

export const MANIFEST_NAME = "aethera-runner-cloudnet.manifest";
export const SIGNATURE_NAME = `${MANIFEST_NAME}.sig`;

export interface ReleaseManifest {
  version: string;
  sha256: { amd64: string; arm64: string };
}

/** The manifest's first line: what it is, and the form's own version. */
const KIND = "aethera-runner-cloudnet 1";
const SHA256 = /^[0-9a-f]{64}$/;
/** An Ed25519 signature is always this long. */
export const SIGNATURE_BYTES = 64;

function checked(version: unknown, sha256: { amd64?: unknown; arm64?: unknown }): ReleaseManifest {
  if (!isVersion(version)) throw new Error("The manifest names no runner version");
  for (const arch of ["amd64", "arm64"] as const) {
    const hash = sha256[arch];
    if (typeof hash !== "string" || !SHA256.test(hash)) throw new Error(`The manifest's SHA-256 for ${arch} is not 64 lower-case hex digits`);
  }
  return { version, sha256: { amd64: sha256.amd64 as string, arm64: sha256.arm64 as string } };
}

/** The manifest of `version` and its executables' SHA-256s: exactly four lines, each ending in a line break. */
export function manifestText(version: string, sha256: { amd64: string; arm64: string }): string {
  const m = checked(version, sha256);
  return `${KIND}\nversion ${m.version}\nsha256 amd64 ${m.sha256.amd64}\nsha256 arm64 ${m.sha256.arm64}\n`;
}

/**
 * A manifest's version and hashes. Refused unless it is exactly what
 * manifestText writes: the four lines in their order, one space between
 * the words, lower-case hex, a line break after the last line and nothing
 * after it.
 */
export function parseManifest(text: string): ReleaseManifest {
  const lines = text.split("\n");
  if (lines.length !== 5 || lines[4] !== "") throw new Error("A manifest is exactly four lines, each ending in a line break");
  if (lines[0] !== KIND) throw new Error(`A manifest starts with "${KIND}"`);
  const version = /^version (\S+)$/.exec(lines[1])?.[1];
  const amd64 = /^sha256 amd64 (\S+)$/.exec(lines[2])?.[1];
  const arm64 = /^sha256 arm64 (\S+)$/.exec(lines[3])?.[1];
  const m = checked(version, { amd64, arm64 });
  if (manifestText(m.version, m.sha256) !== text) throw new Error("Not a manifest as a release writes it");
  return m;
}

/** The arguments of the order `cloudnet.update`: the version and both SHA-256s the panel pins, and nothing else. */
export function parseReleasePin(value: unknown): ReleaseManifest {
  const o = object(value, ["version", "sha256"]);
  const s = object(o.sha256, ["amd64", "arm64"]);
  if (!isVersion(o.version)) fail("Not a version");
  for (const hash of [s.amd64, s.arm64]) if (typeof hash !== "string" || !SHA256.test(hash)) fail("Not a SHA-256");
  return { version: o.version, sha256: { amd64: s.amd64 as string, arm64: s.arm64 as string } };
}

/**
 * Whether `signature` is the release key's Ed25519 signature over the
 * manifest's bytes. False for anything else: another key, a key that is not
 * Ed25519, a signature that is not 64 bytes, a key that does not parse.
 */
export function verifyManifest(text: string, signature: Buffer, publicKeyPem: string): boolean {
  if (signature.length !== SIGNATURE_BYTES) return false;
  try {
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519") return false;
    return verify(null, Buffer.from(text, "utf-8"), key, signature);
  } catch {
    return false;
  }
}
