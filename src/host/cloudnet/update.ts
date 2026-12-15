import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../errors";
import {
  cloudnetAsset,
  MANIFEST_NAME,
  parseManifest,
  RELEASE_BASE,
  SIGNATURE_BYTES,
  SIGNATURE_NAME,
  verifyManifest,
  type ReleaseArch,
  type ReleaseManifest,
} from "../protocol/release";
import { compareVersions } from "../protocol/semver";
import { UPDATE_BINARY_MAX_BYTES, UPDATE_FILES, UPDATE_MANIFEST_MAX_BYTES } from "./helper/request";

/**
 * The runner's part of its own update (the order `cloudnet.update`): it
 * downloads the build the panel pins from its release into its folder
 * `update`, checks it, and has the root helper replace the runner with it
 * (helper/update.ts). The runner runs nothing of what it downloads.
 *
 * The order's SHA-256s are the panel's pins, the signature is the release
 * key's: a build is handed to the helper only when both name it. The helper
 * takes neither from here; it checks the signature and the bytes itself.
 */

/**
 * All downloads of an update together. With the helper's answer, its wait
 * for the new runner and a way back after it, an update ends within the
 * panel's 10 minutes for it (pinned in cloudnet-update.test.ts).
 */
export const DOWNLOAD_MAX_MS = 5 * 60_000;

/** An https address of plain parts. */
const BASE = /^https:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?(\/[A-Za-z0-9._~-]+)*$/;

/**
 * Where releases are: RELEASE_BASE, or the address in AETHERA_RELEASE_BASE,
 * which only tests set. Wherever a build comes from, it must be signed with
 * the release key.
 */
export function releaseBase(raw: string | undefined): string {
  if (!raw) return RELEASE_BASE;
  if (!BASE.test(raw) || raw.split("/").some((part) => part === ".." || part === ".")) {
    throw new Error("AETHERA_RELEASE_BASE is not an https address of releases");
  }
  return raw;
}

function refuse(message: string): never {
  throw new HostError("UPDATE_REFUSED", message);
}

/** The asset at `url`, piece by piece, at most `max` bytes of it. */
async function* download(get: typeof fetch, url: string, max: number, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const name = url.slice(url.lastIndexOf("/") + 1);
  const tooLarge = () => new Error(`The release's ${name} is larger than ${max} bytes`);
  const res = await get(url, { signal });
  try {
    // A release's host sends on to where it keeps its files.
    if (res.url && !res.url.startsWith("https://")) refuse(`The release's ${name} is not at an https address`);
    if (!res.ok || !res.body) throw new Error(`The release answered ${res.status} for ${name}`);
    if (Number(res.headers.get("content-length") ?? 0) > max) throw tooLarge();
    let bytes = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > max) throw tooLarge();
      yield chunk;
    }
  } finally {
    // Not read to its end: let go of the connection.
    if (res.body && !res.body.locked) await res.body.cancel().catch(() => {});
  }
}

async function small(get: typeof fetch, url: string, signal: AbortSignal): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const chunk of download(get, url, UPDATE_MANIFEST_MAX_BYTES, signal)) parts.push(chunk);
  return Buffer.concat(parts);
}

/** Gives the runner `dir` and the folders in it back to write to; links are left as they are. */
async function openUp(dir: string): Promise<void> {
  if (!(await lstat(dir)).isDirectory()) return;
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await openUp(path.join(dir, entry.name));
  }
}

/**
 * Takes the update's folder away: what is in it is of no use once the helper
 * answered, or after a failure. Also one the runner before made without its
 * write bit: the folder is this runner's all the same.
 */
export async function clearUpdate(updateDir: string): Promise<void> {
  const remove = () => rm(updateDir, { recursive: true, force: true });
  try {
    await remove();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw err;
    await openUp(updateDir);
    await remove();
  }
}

/**
 * Downloads the build `pin` names into `updateDir` and, once it is whole
 * and checked, calls `install`, which asks the helper. The folder is gone
 * after that, however it ended: the helper has its own copy by then.
 * Refused (UPDATE_REFUSED) when the pinned version is not newer than the
 * runner's, or the release is not the one the panel pins.
 */
export async function fetchUpdate(o: {
  pin: ReleaseManifest;
  ownVersion: string;
  updateDir: string;
  /** releaseBase(...) */
  base: string;
  publicKeyPem: string;
  arch: ReleaseArch;
  fetch: typeof fetch;
  install: () => Promise<void>;
  maxMs?: number;
}): Promise<void> {
  const { pin, updateDir } = o;
  const order = compareVersions(pin.version, o.ownVersion);
  if (order === null || order <= 0) refuse(`The version ${pin.version} is not newer than this runner's (${o.ownVersion})`);
  const maxMs = o.maxMs ?? DOWNLOAD_MAX_MS;
  const signal = AbortSignal.timeout(maxMs);
  const at = (name: string) => `${o.base}/v${pin.version}/${name}`;
  try {
    try {
      const manifest = await small(o.fetch, at(MANIFEST_NAME), signal);
      const signature = await small(o.fetch, at(SIGNATURE_NAME), signal);
      const text = manifest.toString("utf-8");
      if (signature.length !== SIGNATURE_BYTES || !verifyManifest(text, signature, o.publicKeyPem)) {
        refuse("The release's manifest is not signed with the release key");
      }
      let said: ReleaseManifest;
      try {
        said = parseManifest(text);
      } catch (err) {
        refuse(`The release's manifest is not one: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (said.version !== pin.version) refuse(`The release's manifest is of the version ${said.version}, not ${pin.version}`);
      if (said.sha256.amd64 !== pin.sha256.amd64 || said.sha256.arm64 !== pin.sha256.arm64) {
        refuse("The release's manifest does not name the SHA-256s the panel pins");
      }

      // Its own, and empty: nothing an update before left is taken for this one's.
      await clearUpdate(updateDir);
      await mkdir(updateDir, { mode: 0o700 });
      await writeFile(path.join(updateDir, UPDATE_FILES.manifest), manifest, { flag: "wx", mode: 0o600 });
      await writeFile(path.join(updateDir, UPDATE_FILES.signature), signature, { flag: "wx", mode: 0o600 });
      const file = await open(path.join(updateDir, UPDATE_FILES.binary), "wx", 0o600);
      const hash = createHash("sha256");
      try {
        for await (const chunk of download(o.fetch, at(cloudnetAsset(o.arch)), UPDATE_BINARY_MAX_BYTES, signal)) {
          hash.update(chunk);
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      if (hash.digest("hex") !== pin.sha256[o.arch]) {
        refuse("The executable downloaded is not the one its manifest names (its SHA-256 differs)");
      }
    } catch (err) {
      if (signal.aborted) throw new Error(`The new runner was not downloaded within ${Math.round(maxMs / 1000)} s`);
      throw err;
    }
    await o.install();
  } finally {
    await clearUpdate(updateDir).catch(() => {});
  }
}
