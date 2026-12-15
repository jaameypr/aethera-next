import { execFile } from "node:child_process";
import { constants, type Dirent } from "node:fs";
import { access, chmod, copyFile, cp, lstat, mkdir, open, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { receiveMargin } from "../../limits";
import { syncFolder } from "../../local/write-whole";
import { isUpdateId, placedName, type PlacedFile } from "../../protocol/cloudnet-releases";
import { removeTree } from "../remove-tree";

/**
 * What an update of CloudNet does inside CloudNet's own folder, run as
 * CloudNet's own user (`aethera-runner cloudnet-files …`, system.ts): that
 * folder, and every link in it, is in the hands of whatever runs as that
 * user, its services too. A process that has only that user's rights can do
 * nothing there that they could not do themselves, wherever a link leads.
 *
 *   <dir>/.aethera-update/<id>/plan.json   which files were swapped, and what
 *                                          of the settings has no copy;
 *                                          written before the first one is
 *   <dir>/.aethera-update/<id>/files/      the files before
 *   <dir>/.aethera-update/<id>/settings/   copies of CloudNet's settings and
 *                                          its database, taken while it is
 *                                          stopped: an older CloudNet may not
 *                                          read what a newer one wrote
 *   <dir>/.aethera-update/<id>/going-back  while the way back is not at its
 *                                          end: then these copies are the
 *                                          only whole ones
 *
 * The folder stays after an update, so the files before are there by hand;
 * the next one replaces it. Services, templates and worlds are not touched.
 *
 * The way back loses nothing wherever it ends, and can be gone again: what
 * is in the way is renamed aside (<name>.aethera-old-<id>…), the copy renamed
 * in, and only when all of them are back is what was moved aside deleted.
 */

export const KEPT_FOLDER = ".aethera-update";
/** What CloudNet keeps at the top of its folder. */
const SETTINGS = ["config.json", "launcher.cnl"];
/** Of `local`: everything but what is large and not CloudNet's own (services and templates), or made anew (logs). */
const LOCAL_LEFT_OUT = new Set(["services", "templates", "logs"]);
/** A service may be given this long to end before CloudNet kills it; CloudNet's own default, 5 s, cuts off a world's save. */
export const SERVICE_STOP_SECONDS = 60;
const CONFIG_MAX_BYTES = 1024 * 1024;
const PLAN_MAX_BYTES = 1024 * 1024;
const PLAN = "plan.json";
const GOING_BACK = "going-back";
/** Between the name of what the way back moved aside and the update's id. */
const ASIDE = ".aethera-old-";
/** Behind the name of what is not whole yet, or was copied where it goes. */
const NEXT = ".aethera-new";
const ours = (name: string) => name.includes(ASIDE) || name.endsWith(NEXT);
/** A copy as the original is. */
const AS_IT_IS = { recursive: true, verbatimSymlinks: true, preserveTimestamps: true } as const;
/** A copy is made while CloudNet is down, and is given minutes (system.ts). */
const SETTINGS_MAX_BYTES = 10 * 1024 ** 3;
/** What a disk may take for a small file or a folder. */
const PER_ENTRY_BYTES = 4096;

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code;

async function there(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (err) {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return false;
    throw err;
  }
}

/** What is in `dir`, none of it where that is not there. One that cannot be read is told, not taken for empty. */
async function entriesIn(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return [];
    throw err;
  }
}

async function readAtMost(file: string, max: number): Promise<string> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > max) throw new Error(`${path.basename(file)} is not a plain file of at most ${max} bytes`);
  return readFile(file, "utf-8");
}

/** CloudNet's settings, as paths in its folder: single files, and what `local` holds beside services and templates. */
async function settingsIn(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const one of SETTINGS) if (await there(path.join(dir, one))) found.push(one);
  for (const { name } of await entriesIn(path.join(dir, "local"))) if (!LOCAL_LEFT_OUT.has(name) && !ours(name)) found.push(`local/${name}`);
  // The modules' own settings: modules/<name>/, beside the jars.
  for (const one of await entriesIn(path.join(dir, "modules"))) if (one.isDirectory() && !ours(one.name)) found.push(`modules/${one.name}`);
  return found;
}

/** Whether a copy can hold `file`: a pipe or a socket it cannot, nor what is closed to CloudNet's own user. */
async function copies(file: string): Promise<boolean> {
  const info = await lstat(file);
  if (info.isSymbolicLink()) return true;
  if (!info.isFile() && !info.isDirectory()) return false;
  return access(file, info.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK).then(
    () => true,
    () => false,
  );
}

/** What a copy of the settings takes, and what it would be without. Looked at while CloudNet runs: what goes meanwhile is gone. */
async function measure(dir: string): Promise<{ bytes: number; entries: number; leftOut: string[] }> {
  const sum = { bytes: 0, entries: 0, leftOut: [] as string[] };
  const look = async (relative: string): Promise<void> => {
    const file = path.join(dir, relative);
    if (!(await copies(file))) {
      sum.leftOut.push(relative);
      return;
    }
    const info = await lstat(file);
    sum.entries++;
    if (info.isFile()) sum.bytes += info.size;
    if (info.isDirectory()) for (const one of await readdir(file)) await gone(look(`${relative}/${one}`));
  };
  const gone = (work: Promise<void>) =>
    work.catch((err: unknown) => {
      if (codeOf(err) !== "ENOENT") throw err;
    });
  for (const one of await settingsIn(dir)) await gone(look(one));
  return sum;
}

const keptAt = (dir: string, id: string) => {
  if (!isUpdateId(id)) throw new Error("Not an update's id");
  return path.join(dir, KEPT_FOLDER, id);
};

/** Where the folder the next update replaces holds the only whole copies of settings: of an update that is not taken back yet. */
async function assertTakenBack(dir: string): Promise<void> {
  const all = path.join(dir, KEPT_FOLDER);
  for (const { name } of await entriesIn(all)) {
    if (!(await there(path.join(all, name, GOING_BACK)))) continue;
    throw new Error(
      `An update before this one was not taken back whole. CloudNet's settings and database from before it are in ${path.join(all, name, "settings")}: ` +
        `put back what is missing, then move ${all} away`,
    );
  }
}

/** Makes the folder for what update `id` keeps, in place of what the one before it kept. */
async function makeRoom(dir: string, id: string): Promise<string> {
  const kept = keptAt(dir, id);
  await assertTakenBack(dir);
  // As much of it as can be: what stays is not in the way.
  await removeTree(path.join(dir, KEPT_FOLDER)).catch(() => {});
  await mkdir(path.join(kept, "files"), { recursive: true, mode: 0o700 });
  return kept;
}

/**
 * Looks, while CloudNet still runs, whether the swap can come to its end:
 * `no` says why not. `leftOut`: what of the settings no copy can hold; it
 * stays where it is, there and back.
 */
export async function makeReady(o: {
  dir: string;
  staged: string;
  id: string;
  files: readonly PlacedFile[];
  /** The disk's free bytes, for this user. */
  free?: () => Promise<number>;
}): Promise<{ no: string | null; leftOut: string[] }> {
  const free = o.free ?? (async () => statfs(o.dir).then((disk) => disk.bavail * disk.bsize));
  try {
    const kept = await makeRoom(o.dir, o.id);
    const { bytes, entries, leftOut } = await measure(o.dir);
    const no = async (why: string) => {
      await removeTree(kept).catch(() => {});
      return { no: why, leftOut };
    };
    if (bytes > SETTINGS_MAX_BYTES) {
      return no(`CloudNet's settings and modules take ${Math.round(bytes / 1024 ** 3)} GB, which is too much to copy while CloudNet is down: look at ${o.dir}/local and ${o.dir}/modules`);
    }
    if (JSON.stringify(leftOut).length > PLAN_MAX_BYTES / 2) return no(`${leftOut.length} files of CloudNet's settings cannot be copied, as ${leftOut[0]}`);
    let size = bytes + entries * PER_ENTRY_BYTES;
    for (const file of o.files) {
      const at = path.join(o.dir, file.path);
      if (await there(at)) size += (await lstat(at)).size + (await lstat(path.join(o.staged, placedName(file)))).size;
    }
    const needed = size + receiveMargin(size);
    if (needed > (await free())) {
      return no(`The node's disk has not enough free space for a copy of CloudNet's settings and database: ${Math.ceil(needed / 1024 ** 2)} MB are needed`);
    }
    return { no: null, leftOut };
  } catch (err) {
    return { no: err instanceof Error ? err.message : String(err), leftOut: [] };
  }
}

/**
 * Puts `files` (from `staged`, one name each) in the place of CloudNet's,
 * and keeps what was there. CloudNet is stopped. All is copied before the
 * first file is replaced, each in one step.
 */
export async function swapIn(o: { dir: string; staged: string; id: string; files: readonly PlacedFile[] }): Promise<void> {
  const kept = await makeRoom(o.dir, o.id);
  // A module that is not there (the owner took the Bridge out) stays out.
  const files: PlacedFile[] = [];
  for (const file of o.files) if (await there(path.join(o.dir, file.path))) files.push(file);
  const next = (file: PlacedFile) => `${path.join(o.dir, file.path)}${NEXT}`;
  try {
    const leftOut: string[] = [];
    for (const one of await settingsIn(o.dir)) {
      await cp(path.join(o.dir, one), path.join(kept, "settings", one), {
        ...AS_IT_IS,
        filter: async (from) => {
          const can = await copies(from);
          if (!can) leftOut.push(path.relative(o.dir, from).split(path.sep).join("/"));
          return can;
        },
      });
    }
    for (const file of files) {
      await cp(path.join(o.dir, file.path), path.join(kept, "files", placedName(file)), AS_IT_IS);
      await removeTree(next(file));
      await copyFile(path.join(o.staged, placedName(file)), next(file), constants.COPYFILE_EXCL);
      const handle = await open(next(file), "r+");
      try {
        await handle.chmod(0o644);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    const plan = JSON.stringify({ files: files.map((f) => f.path), leftOut } satisfies Plan);
    if (Buffer.byteLength(plan) > PLAN_MAX_BYTES) throw new Error("Too many files of CloudNet's settings cannot be copied");
    // The copies are on the disk before anything is replaced, should the power fail: the whole disk at once, not file by file.
    if (process.platform === "linux") await promisify(execFile)("/usr/bin/sync", ["-f", kept]).catch(() => {});
    await writeFile(path.join(kept, PLAN), plan, { flag: "wx", mode: 0o600, flush: true });
    await syncFolder(kept);
  } catch (err) {
    // Nothing is swapped yet. Half a copy is of no use, and CloudNet needs the room.
    for (const file of [kept, ...files.map(next)]) await removeTree(file).catch(() => {});
    throw err;
  }
  for (const file of files) await rename(next(file), path.join(o.dir, file.path));
  await syncFolder(o.dir);
}

interface Plan {
  files: string[];
  leftOut: string[];
}

async function readPlan(file: string): Promise<Plan> {
  const plan = JSON.parse(await readAtMost(file, PLAN_MAX_BYTES)) as Partial<Plan> | null;
  const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string");
  if (!plan || !texts(plan.files) || !texts(plan.leftOut)) throw new Error("The update's plan cannot be read");
  return { files: plan.files, leftOut: plan.leftOut };
}

/**
 * Renames `from` to `to`. A folder that is closed to its own user can neither
 * be moved to another one nor have something put into it: such a one is
 * opened for that, and closed again. On another disk, which the owner's
 * `local` may be, it is copied there; `from` then stays under another name.
 */
async function move(from: string, to: string, by: typeof rename): Promise<void> {
  const closed: { at: string[]; mode: number }[] = [];
  const openFolder = async (dir: string, at: string[]) => {
    const info = await lstat(dir);
    if (!info.isDirectory() || (info.mode & 0o300) === 0o300) return;
    await chmod(dir, (info.mode & 0o777) | 0o700);
    closed.push({ at, mode: info.mode & 0o7777 });
  };
  const [before, after] = [path.dirname(from), path.dirname(to)];
  try {
    for (const dir of new Set([before, after])) await openFolder(dir, [dir]);
    if (before !== after) await openFolder(from, [to, from]);
    await by(from, to).catch(async (err: unknown) => {
      if (codeOf(err) !== "EXDEV") throw err;
      await removeTree(`${to}${NEXT}`);
      await cp(from, `${to}${NEXT}`, AS_IT_IS);
      await rename(`${to}${NEXT}`, to);
      await rename(from, `${from}${NEXT}`);
    });
  } finally {
    for (const { at, mode } of closed) {
      for (const one of at) if (await chmod(one, mode).then(() => true, () => false)) break;
    }
  }
}

/**
 * Puts everything back as it was before the swap of `id`; nothing when that
 * never began. Safe to run again, wherever it ended: what is back already is
 * not in the kept folder any more. Goes on past what cannot be put back, and
 * names it in the end. Resolves to what stays aside, as it holds something
 * that has no copy and could not be put back either.
 */
export async function swapBack(o: { dir: string; id: string; rename?: typeof rename }): Promise<string[]> {
  const kept = keptAt(o.dir, o.id);
  const by = o.rename ?? rename;
  if (!(await there(path.join(kept, PLAN)))) {
    await removeTree(kept).catch(() => {});
    return [];
  }
  const plan = await readPlan(path.join(kept, PLAN));
  await writeFile(path.join(kept, GOING_BACK), "", { mode: 0o600, flush: true });
  await syncFolder(kept);

  const aside = `${ASIDE}${o.id}`;
  /** What this update's way back moved aside from `relative`, the first one first. */
  const asideOf = async (relative: string): Promise<string[]> => {
    const at = path.join(o.dir, relative);
    const found: string[] = [];
    for (let n = 0; await there(`${at}${aside}${n || ""}`); n++) found.push(`${relative}${aside}${n || ""}`);
    return found;
  };
  const failed: string[] = [];
  const putBack = async (from: string, relative: string) => {
    const to = path.join(o.dir, relative);
    try {
      if (!(await there(from))) return;
      if (await there(to)) await move(to, `${to}${aside}${(await asideOf(relative)).length || ""}`, by);
      await move(from, to, by);
    } catch (err) {
      failed.push(`${relative} (${codeOf(err) ?? String(err)})`);
    }
  };

  for (const one of plan.files) {
    await putBack(path.join(kept, "files", path.basename(one)), one);
    await removeTree(path.join(o.dir, `${one}${NEXT}`)).catch(() => {});
  }
  const tops: string[] = [...SETTINGS];
  for (const top of ["local", "modules"]) {
    const names = new Set((await entriesIn(path.join(kept, "settings", top))).map((one) => one.name).filter((name) => !name.endsWith(NEXT)));
    // Back already, by a run before this one.
    for (const { name } of await entriesIn(path.join(o.dir, top))) if (name.includes(aside)) names.add(name.slice(0, name.indexOf(aside)));
    tops.push(...[...names].map((one) => `${top}/${one}`));
  }
  for (const one of tops) await putBack(path.join(kept, "settings", one), one);
  if (failed.length) throw new Error(`${failed.slice(0, 5).join(", ")}${failed.length > 5 ? ` and ${failed.length - 5} more` : ""}`);

  // What had no copy is in what was moved aside.
  const stays = new Set<string>();
  for (const one of plan.leftOut) {
    const top = one.split("/").slice(0, 2).join("/");
    for (const old of await asideOf(top)) {
      const from = path.join(o.dir, `${old}${one.slice(top.length)}`);
      const to = path.join(o.dir, one);
      try {
        if (!(await there(to)) && (await there(from))) await move(from, to, by);
      } catch {
        stays.add(old);
      }
    }
  }
  await syncFolder(o.dir);
  for (const top of ["local", "modules"]) await syncFolder(path.join(o.dir, top)).catch(() => {});
  await rm(path.join(kept, GOING_BACK));
  for (const one of [...plan.files, ...tops]) {
    for (const old of await asideOf(one)) if (!stays.has(old)) await removeTree(path.join(o.dir, old)).catch(() => {});
  }
  return [...stays];
}

/**
 * Gives services SERVICE_STOP_SECONDS to end, if CloudNet's config gives
 * them less. Returns whether it changed the file: CloudNet is then told to
 * read it. The rest of the file stays as it is said there.
 */
export async function raiseStopTime(dir: string): Promise<boolean> {
  const file = path.join(dir, "config.json");
  const config = JSON.parse(await readAtMost(file, CONFIG_MAX_BYTES)) as Record<string, unknown> | null;
  const now = config?.processTerminationTimeoutSeconds;
  if (!config || typeof now !== "number" || now >= SERVICE_STOP_SECONDS) return false;
  const next = `${file}${NEXT}`;
  await rm(next, { recursive: true, force: true });
  await writeFile(next, `${JSON.stringify({ ...config, processTerminationTimeoutSeconds: SERVICE_STOP_SECONDS }, null, 2)}\n`, {
    flag: "wx",
    mode: (await lstat(file)).mode & 0o777,
    flush: true,
  });
  await rename(next, file);
  return true;
}
