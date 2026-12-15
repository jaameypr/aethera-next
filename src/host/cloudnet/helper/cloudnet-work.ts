import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../../errors";
import { syncFolder, writeWhole } from "../../local/write-whole";
import { fail, object } from "../../protocol/check";
import {
  cloudnetRelease,
  compareCloudnetVersions,
  isUpdateId,
  parseCloudnetUpdateResult,
  placedFiles,
  placedName,
  type CloudnetRelease,
  type CloudnetUpdateResult,
} from "../../protocol/cloudnet-releases";
import { readSmall } from "../config";
import { HELPER_RUNTIME_MAX_MS } from "./request";

/**
 * An update of CloudNet as it lies in root's folder on the node, between the
 * helper that takes the order (cloudnet-stage, here), the unit that carries
 * it out (cloudnet-update.ts) and the runner that tells the panel of it:
 *
 *   <helper>/cloudnet-update/            made first, in one step: one update
 *                                        at a time. While it is there, there
 *                                        is something to do or to undo, and
 *                                        the unit runs at boot too
 *     files/                             CloudNet's files, checked; readable
 *                                        by CloudNet's user, who copies them
 *     services.json                      root's alone: the static services
 *                                        to start again
 *     work.json                          0644, written last by the stage:
 *                                        which update, and how far it is
 *   <helper>/last-cloudnet-update.json   0644: how the last one ended
 *
 * Whose word counts: the version must be one this build lists, with the
 * bytes it lists (cloudnet-releases.ts), and newer than the one installed by
 * root's own record (cloudnet.json), read once the folder is made. So a
 * runner that is not itself brings no jar of its own, the panel brings only
 * what a signed build of the runner lists, and neither brings an older one
 * back.
 */

export const WORK_FOLDER = "cloudnet-update";
export const WORK_FILE = "work.json";
export const STAGED_FOLDER = "files";
export const LAST_CLOUDNET_UPDATE_FILE = "last-cloudnet-update.json";
/** CloudNet's largest file is about 5 MiB. */
export const CLOUDNET_FILE_MAX_BYTES = 64 * 1024 * 1024;
const SMALL_MAX_BYTES = 64 * 1024;

/**
 * How far an update is: `ready` (staged, nothing of CloudNet touched),
 * `stopping` (CloudNet stops), `swapping` (its files change), `starting` (the
 * new one starts), `good` (it answered), `back` (the one before comes back).
 */
export const PHASES = ["ready", "stopping", "swapping", "starting", "good", "back"] as const;
export type Phase = (typeof PHASES)[number];

export interface CloudnetWork {
  id: string;
  from: string;
  version: string;
  phase: Phase;
}

export const workFolder = (helperDir: string) => path.join(helperDir, WORK_FOLDER);

async function readJson(file: string): Promise<unknown> {
  return JSON.parse((await readSmall(file, SMALL_MAX_BYTES)).text);
}

async function isThere(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** The update at work, or null when there is none (or its stage is not done). */
export async function readWork(helperDir: string): Promise<CloudnetWork | null> {
  const file = path.join(workFolder(helperDir), WORK_FILE);
  if (!(await isThere(file))) return null;
  const o = object(await readJson(file), ["id", "from", "version", "phase"]);
  const phase = PHASES.find((one) => one === o.phase);
  if (!isUpdateId(o.id) || typeof o.from !== "string" || typeof o.version !== "string" || !phase) fail("Not an update of CloudNet");
  return { id: o.id, from: o.from, version: o.version, phase };
}

export async function writeWork(helperDir: string, work: CloudnetWork): Promise<void> {
  await writeWhole(workFolder(helperDir), WORK_FILE, `${JSON.stringify(work)}\n`, { dir: 0o755, file: 0o644 });
}

/** How the last update of CloudNet ended; null when there was none. */
export async function readLastCloudnetUpdate(helperDir: string): Promise<CloudnetUpdateResult | null> {
  const file = path.join(helperDir, LAST_CLOUDNET_UPDATE_FILE);
  return (await isThere(file)) ? parseCloudnetUpdateResult(await readJson(file)) : null;
}

function refuse(message: string): never {
  throw new HostError("UPDATE_REFUSED", message);
}

/** The release an update to `version` puts in place of `installed`; refused unless this build lists it and it is newer. */
export function releaseToUpdateTo(version: string, installed: string, releases?: readonly CloudnetRelease[]): CloudnetRelease {
  const release = cloudnetRelease(version, releases);
  if (!release) refuse(`This node's runner does not know CloudNet ${version}: update the runner first`);
  const order = compareCloudnetVersions(version, installed);
  if (order === null || order <= 0) refuse(`CloudNet ${version} is not newer than the one installed (${installed})`);
  return release;
}

/** Copies `from` to the new file `to`, hashing what it writes; fails unless that is `sha256`. */
async function copyPinned(from: FileHandle, to: string, sha256: string, what: string): Promise<void> {
  const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
  const copy = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    for (let bytes = 0; ; ) {
      const { bytesRead } = await from.read(buffer, 0, buffer.length, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > CLOUDNET_FILE_MAX_BYTES) refuse(`CloudNet's ${what} is larger than ${CLOUDNET_FILE_MAX_BYTES} bytes`);
      const part = buffer.subarray(0, bytesRead);
      hash.update(part);
      for (let at = 0; at < part.length; ) at += (await copy.write(part, at, part.length - at)).bytesWritten;
    }
    if (hash.digest("hex") !== sha256) refuse(`CloudNet's ${what} is not the one this build pins (its SHA-256 differs)`);
    await copy.chmod(0o644);
    await copy.sync();
  } finally {
    await copy.close();
  }
}

/** The SHA-256 of the staged `file`, read whole. */
export async function sha256Of(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    for (let bytes = 0; ; ) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/**
 * Takes an update in: CloudNet's files are copied from the runner's folder
 * into root's, each only if it is the pinned one, and the unit is started.
 * Refused (UPDATE_REFUSED) with nothing left behind otherwise. An update that
 * is there already is not touched; its unit is started again, for one whose
 * unit did not come to its end.
 */
export async function stageCloudnetUpdate(o: {
  id: string;
  version: string;
  helperDir: string;
  /** CloudNet's version by root's own record, read when it is asked. */
  installed: () => Promise<string>;
  /** Opens a file of the runner's folder without following a link (update.ts, updateFolder). */
  source: () => Promise<(name: string) => Promise<FileHandle>>;
  startUnit: () => Promise<void>;
  releases?: readonly CloudnetRelease[];
  now?: () => number;
}): Promise<void> {
  const folder = workFolder(o.helperDir);
  const take = async (): Promise<boolean> => {
    try {
      await mkdir(folder, { mode: 0o755 });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      return false;
    }
  };
  if (!(await take())) {
    if (await isThere(path.join(folder, WORK_FILE))) {
      await o.startUnit().catch(() => {});
      refuse("An update of CloudNet is under way on this node");
    }
    // A stage writes work.json last. One older than a helper runs was cut short: nothing of CloudNet was touched.
    const age = (o.now ?? Date.now)() - (await lstat(folder)).mtimeMs;
    if (age <= HELPER_RUNTIME_MAX_MS) refuse("An update of CloudNet is under way on this node");
    await rm(folder, { recursive: true, force: true });
    if (!(await take())) refuse("An update of CloudNet is under way on this node");
  }
  try {
    const from = await o.installed();
    const release = releaseToUpdateTo(o.version, from, o.releases);
    const staged = path.join(folder, STAGED_FOLDER);
    await mkdir(staged, { mode: 0o755 });
    const openFile = await o.source();
    for (const file of placedFiles(release)) {
      const handle = await openFile(placedName(file));
      try {
        await copyPinned(handle, path.join(staged, placedName(file)), file.sha256, file.path);
      } finally {
        await handle.close();
      }
    }
    await syncFolder(staged);
    await writeWork(o.helperDir, { id: o.id, from, version: o.version, phase: "ready" });
    await o.startUnit();
  } catch (err) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
