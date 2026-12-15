import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readlink, realpath, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { HostError, isHostError } from "../../errors";
import { syncFolder, writeWhole } from "../../local/write-whole";
import { fail, object } from "../../protocol/check";
import { isVersion, printable } from "../../protocol/messages";
import { parseManifest, SIGNATURE_BYTES, verifyManifest, type ReleaseArch } from "../../protocol/release";
import { compareVersions } from "../../protocol/semver";
import { readSmall } from "../config";
import { takeLock } from "./lock";
import {
  HELPER_UPDATE_RUNTIME_MAX_MS,
  UPDATE_BINARY_MAX_BYTES,
  UPDATE_FILES,
  UPDATE_MANIFEST_MAX_BYTES,
  type HelperAnswer,
} from "./request";
import type { HelperSystem } from "./system";

/**
 * The root helper's `update`: the CloudNet runner's executable is replaced
 * with the build the runner downloaded into its own folder, and the one
 * before comes back when the new one has no session with the panel in time.
 *
 * The runner is not trusted with any of it. The helper takes a build only
 * when the release key, compiled into the helper, signed a manifest of
 * exactly the version asked for, when that version is newer than the one
 * that runs (its own, so a helper that is not the installed executable any
 * more takes none), and when the bytes it put in place are the ones the
 * manifest names: it hashes what it writes, so a file that changes while it
 * is read is refused. It runs nothing from the runner's folder, and follows
 * no link there: each file is opened with O_NOFOLLOW (and O_NONBLOCK, so a
 * pipe does not hold it), must be a plain file, and must lie where it was
 * asked for, also when the folder became a link meanwhile.
 *
 *   <bin>/aethera-runner.new    the copy, until it is whole and checked
 *   <bin>/aethera-runner.old    the runner before, kept after an update
 *   <results>/last-update.json  root 0644: how the last update ended; the
 *                               runner tells the panel of a failed one
 *   <results>/update.lock       while an update is at work: one at a time,
 *                               also against an update by hand on the node
 *                               (install-cloudnet.ts, cn_update)
 *
 * A helper that is stopped while it waits (SIGTERM, as on a reboot) goes back
 * to the runner before at once: nobody would see any more whether the new
 * one works. One that is killed (a power cut) cannot: the new runner stays,
 * and the next update, or the one by hand, finds the lock and says so.
 */

export const RUNNER_BIN = "/usr/local/bin/aethera-runner";
/** The executable this process runs, also after another took its place (Linux). */
export const OWN_EXE = "/proc/self/exe";
export const LAST_UPDATE_FILE = "last-update.json";
export const UPDATE_LOCK_FILE = "update.lock";
/** How long the new runner has for its first session with the panel. */
export const UPDATE_WAIT_MS = 120_000;
/**
 * Between the helper's answer and the runner's restart: the runner, which
 * the restart ends, passes the answer on to the panel first (as long as a
 * servers runner's update waits, runner/self-update.ts).
 */
export const UPDATE_RESTART_DELAY_MS = 2_000;
const POLL_MS = 1_000;
const CUT_SHORT = "The update was cut short before the new runner had a session with the panel: the helper was stopped, as on a reboot";
/** session-ok holds a version, nothing else. */
const MARKER_MAX_BYTES = 64;
const RESULT_MAX_BYTES = 4 * 1024;
/** What of a failure's reason is kept: what the panel takes of it (messages.ts, parseVersion). */
const REASON_MAX = 300;
const COPY_BYTES = 1024 * 1024;
const FLAG = (flag: number | undefined) => (process.platform === "win32" ? 0 : (flag ?? 0));
const READ_PLAIN = constants.O_RDONLY | FLAG(constants.O_NOFOLLOW) | FLAG(constants.O_NONBLOCK);

export type LastUpdate =
  | { version: string; ok: true; at: string }
  | { version: string; ok: false; at: string; reason: string };

/** How the last update ended, as the helper wrote it into `file`; null when there is none. */
export async function readLastUpdate(file: string): Promise<LastUpdate | null> {
  try {
    await lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const value: unknown = JSON.parse((await readSmall(file, RESULT_MAX_BYTES)).text);
  const o = object(value, ["version", "ok", "at"], ["reason"]);
  if (!isVersion(o.version)) fail("Not a version");
  if (typeof o.at !== "string" || Number.isNaN(Date.parse(o.at))) fail("Not a time");
  if (o.ok === true) {
    object(value, ["version", "ok", "at"]);
    return { version: o.version, ok: true, at: o.at };
  }
  if (o.ok !== false || typeof o.reason !== "string" || o.reason.length > REASON_MAX) fail("Not an update's result");
  return { version: o.version, ok: false, at: o.at, reason: o.reason };
}

function refuse(message: string): never {
  throw new HostError("UPDATE_REFUSED", message);
}

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? "error";
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Waits `ms`, or until `signal`. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/** Whether there is anything at `file`. */
const isThere = (file: string) => lstat(file).then(() => true, () => false);

/**
 * Whether the executable this process runs (`ownExe`) is the one installed
 * at `binPath`: the same file, not one of the same name. A helper waits up
 * to 5 s for its line, and the runner may be replaced in that time: the
 * version compiled into the helper then says nothing of the runner's.
 */
async function isInstalled(ownExe: string, binPath: string): Promise<boolean> {
  try {
    const [own, installed] = await Promise.all([stat(ownExe, { bigint: true }), lstat(binPath, { bigint: true })]);
    return own.dev === installed.dev && own.ino === installed.ino;
  } catch {
    return false;
  }
}

/** A plain file, opened without following a link and without waiting for a pipe's writer. */
async function openPlain(file: string): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(file, READ_PLAIN);
  } catch (err) {
    if (codeOf(err) === "ELOOP") refuse(`${file} is a link, not a file`);
    refuse(`${file} cannot be read (${codeOf(err)})`);
  }
  if (!(await handle.stat()).isFile()) {
    await handle.close();
    refuse(`${file} is not a plain file`);
  }
  return handle;
}

/** All of `handle`, at most `max` bytes, whatever its size was said to be. */
async function readAll(handle: FileHandle, max: number, what: string): Promise<Buffer> {
  const buffer = Buffer.alloc(max + 1);
  let bytes = 0;
  while (bytes < buffer.length) {
    const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
    if (!bytesRead) break;
    bytes += bytesRead;
  }
  if (bytes > max) refuse(`${what} is larger than ${max} bytes`);
  return buffer.subarray(0, bytes);
}

/**
 * Opens files of the runner's update folder. The folder's parent is the
 * runner's own, so it can put a link in the folder's place at any time:
 * where an opened file really lies is asked of the kernel, and must be the
 * folder itself. What is above the runner's state folder is root's, and is
 * taken as it is.
 */
export async function updateFolder(dir: string): Promise<(name: string) => Promise<FileHandle>> {
  let info;
  try {
    info = await lstat(dir);
  } catch (err) {
    refuse(`The update's folder cannot be read (${codeOf(err)})`);
  }
  if (!info.isDirectory()) refuse("The update's folder is a link or not a folder");
  const state = path.dirname(dir);
  const real = path.join(await realpath(path.dirname(state)), path.basename(state), path.basename(dir));
  return async (name) => {
    const handle = await openPlain(path.join(dir, name));
    if (process.platform === "linux") {
      const at = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (at !== path.join(real, name)) {
        await handle.close();
        refuse(`${path.join(dir, name)} was reached by a link`);
      }
    }
    return handle;
  };
}

/** Writes all of `data`. */
async function writeAll(to: FileHandle, data: Buffer): Promise<void> {
  for (let at = 0; at < data.length; ) at += (await to.write(data, at, data.length - at)).bytesWritten;
}

/**
 * Copies `from` to the new file `to`, hashing what it writes. Only once
 * that is `sha256` is the copy made executable; it is on disk then.
 */
async function copyChecked(from: FileHandle, to: string, sha256: string): Promise<void> {
  if ((await from.stat()).size > UPDATE_BINARY_MAX_BYTES) refuse(`The new runner is larger than ${UPDATE_BINARY_MAX_BYTES} bytes`);
  await unlink(to).catch((err) => {
    if (codeOf(err) !== "ENOENT") throw err;
  });
  const copy = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | FLAG(constants.O_NOFOLLOW), 0o600);
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(COPY_BYTES);
    for (let bytes = 0; ; ) {
      const { bytesRead } = await from.read(buffer, 0, buffer.length, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > UPDATE_BINARY_MAX_BYTES) refuse(`The new runner is larger than ${UPDATE_BINARY_MAX_BYTES} bytes`);
      hash.update(buffer.subarray(0, bytesRead));
      await writeAll(copy, buffer.subarray(0, bytesRead));
    }
    if (hash.digest("hex") !== sha256) refuse("The new runner is not the one its manifest names (its SHA-256 differs)");
    // Root's, also where the folder hands its group on (Debian's /usr/local once did).
    if (process.getuid?.() === 0) await copy.chown(0, 0);
    await copy.chmod(0o755);
    await copy.sync();
  } finally {
    await copy.close();
  }
}

/** Whether the runner at work had a session as `version`: `marker` says so, a plain file that holds it alone. */
async function sessionOf(marker: string, version: string): Promise<boolean> {
  try {
    const handle = await openPlain(marker);
    try {
      return (await readAll(handle, MARKER_MAX_BYTES, marker)).equals(Buffer.from(version));
    } finally {
      await handle.close();
    }
  } catch {
    // Not there yet, or not one a runner writes.
    return false;
  }
}

/**
 * Replaces the runner at `binPath` with the build in `updateDir`. Resolves
 * once the new one is in place, with what the runner is answered; `finish`
 * then restarts the runner, waits for its session and, without one, goes
 * back to the runner before. Refused (UPDATE_REFUSED) with nothing changed
 * unless the build is signed, the version asked for, newer and whole.
 */
export async function runUpdate(o: {
  version: string;
  /** The version that runs: the helper's own, since it is the same executable (ownExe). */
  currentVersion: string;
  updateDir: string;
  binPath: string;
  /** This process's executable (OWN_EXE): an update is refused unless it is the one at binPath. */
  ownExe: string;
  publicKeyPem: string;
  arch: ReleaseArch;
  system: Pick<HelperSystem, "restartRunner">;
  /** Why this machine takes no update now, or null: asked before anything is read (the panel's machine, links.ts). */
  machine?: () => Promise<string | null>;
  /** The file the runner writes its version into after each session (session-ok). */
  sessionMarker: string;
  /** Root's folder for the result and the lock. */
  resultDir: string;
  waitMs?: number;
  restartDelayMs?: number;
  pollMs?: number;
  /** The helper is being stopped (SIGTERM): what is not done is taken back, at once. */
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** For tests: runs after the update's folder was looked at, before a file of it is opened. */
  beforeRead?: () => Promise<void>;
}): Promise<{ answer: HelperAnswer & { ok: true }; finish: () => Promise<void> }> {
  const { version, binPath, signal } = o;
  const waitMs = o.waitMs ?? UPDATE_WAIT_MS;
  const log = o.log ?? (() => {});
  const copy = `${binPath}.new`;
  const before = `${binPath}.old`;
  let leftBehind = false;
  const release = await takeLock(path.join(o.resultDir, UPDATE_LOCK_FILE), {
    waitMs: 0,
    staleMs: HELPER_UPDATE_RUNTIME_MAX_MS,
    what: "The update's lock",
    busy: () => new HostError("UPDATE_REFUSED", "An update of this runner is under way"),
    onLeftBehind: () => (leftBehind = true),
  });

  try {
    // Killed after it replaced the runner and before it wrote how that ended.
    if (leftBehind && (await isThere(before)) && !(await isThere(path.join(o.resultDir, LAST_UPDATE_FILE)))) {
      log(`An update before this one was cut short (its helper was killed, as by a power cut): nobody saw whether the runner it put in place works. The one before that is ${before}.`);
    }
    if (!(await lstat(binPath)).isFile()) refuse(`${binPath} is not a plain file`);
    // Under the lock, so it stays so: an update by hand takes the same one.
    if (!(await isInstalled(o.ownExe, binPath))) refuse("The runner was replaced since this helper started: try again");
    const order = compareVersions(version, o.currentVersion);
    if (order === null || order <= 0) refuse(`The version ${version} is not newer than the runner's (${o.currentVersion})`);
    const problem = (await o.machine?.()) ?? null;
    if (problem !== null) refuse(problem);
    const openFile = await updateFolder(o.updateDir);
    await o.beforeRead?.();
    const read = async (name: string, max: number) => {
      const handle = await openFile(name);
      try {
        return await readAll(handle, max, `The update's ${name}`);
      } finally {
        await handle.close();
      }
    };
    const text = (await read(UPDATE_FILES.manifest, UPDATE_MANIFEST_MAX_BYTES)).toString("utf-8");
    const signature = await read(UPDATE_FILES.signature, UPDATE_MANIFEST_MAX_BYTES);
    if (signature.length !== SIGNATURE_BYTES) refuse(`The manifest's signature is not ${SIGNATURE_BYTES} bytes`);
    if (!verifyManifest(text, signature, o.publicKeyPem)) refuse("The new runner's manifest is not signed with the release key");
    let manifest;
    try {
      manifest = parseManifest(text);
    } catch (err) {
      refuse(`The new runner's manifest is not one: ${messageOf(err)}`);
    }
    if (manifest.version !== version) refuse(`The new runner's manifest is of the version ${manifest.version}, not ${version}`);

    const binary = await openFile(UPDATE_FILES.binary);
    try {
      await copyChecked(binary, copy, manifest.sha256[o.arch]);
    } finally {
      await binary.close();
    }

    if (signal?.aborted) throw new Error(CUT_SHORT);
    // The runner before gets its second name first, and the new one then
    // takes the first in one step: there is a runner at every moment.
    await unlink(before).catch((err) => {
      if (codeOf(err) !== "ENOENT") throw err;
    });
    await link(binPath, before);
    // Says how an update before this one ended: not this one's.
    await unlink(path.join(o.resultDir, LAST_UPDATE_FILE)).catch(() => {});
    await rename(copy, binPath);
    await syncFolder(path.dirname(binPath));
  } catch (err) {
    await unlink(copy).catch(() => {});
    await release();
    if (isHostError(err)) throw err;
    throw new Error(`The runner could not be replaced: ${messageOf(err)}`);
  }

  const note = async (said: LastUpdate) => {
    try {
      await writeWhole(o.resultDir, LAST_UPDATE_FILE, `${JSON.stringify(said)}\n`, { dir: 0o755, file: 0o644 });
    } catch (err) {
      log(`The update's result could not be written: ${messageOf(err)}`);
    }
  };

  const finish = async () => {
    try {
      await sleep(o.restartDelayMs ?? UPDATE_RESTART_DELAY_MS, signal);
      let why: string | null = signal?.aborted ? CUT_SHORT : null;
      try {
        if (why === null) await o.system.restartRunner();
        const until = Date.now() + waitMs;
        while (why === null && !(await sessionOf(o.sessionMarker, version))) {
          if (signal?.aborted) {
            why = CUT_SHORT;
            break;
          }
          if (Date.now() >= until) {
            why = `The new runner had no session with the panel within ${Math.round(waitMs / 1000)} s`;
            break;
          }
          await sleep(o.pollMs ?? POLL_MS, signal);
        }
      } catch (err) {
        // A stop ends the systemctl it waits for as well.
        why = signal?.aborted ? CUT_SHORT : `The new runner could not be started: ${messageOf(err)}`;
      }
      const at = () => new Date().toISOString();
      if (why === null) {
        await note({ version, ok: true, at: at() });
        log(`The runner is ${version} now; the one before stays as ${before}.`);
        return;
      }
      try {
        await rename(before, binPath);
        await syncFolder(path.dirname(binPath));
      } catch (err) {
        why = `The runner before could not be put back (${codeOf(err)}). ${why}`;
      }
      log(`${why}: back to ${o.currentVersion}.`);
      // Written before the runner starts: it tells the panel with its first answer.
      await note({ version, ok: false, at: at(), reason: printable(why).slice(0, REASON_MAX) });
      await o.system.restartRunner().catch((err) => log(`The runner before could not be started: ${messageOf(err)}`));
    } finally {
      await release();
    }
  };
  return { answer: { ok: true, state: "updating" }, finish };
}
