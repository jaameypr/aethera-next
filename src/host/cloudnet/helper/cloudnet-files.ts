import { constants } from "node:fs";
import { copyFile, cp, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { syncFolder } from "../../local/write-whole";
import { isUpdateId, placedName, type PlacedFile } from "../../protocol/cloudnet-releases";

/**
 * What an update of CloudNet does inside CloudNet's own folder, run as
 * CloudNet's own user (`aethera-runner cloudnet-files …`, system.ts): that
 * folder, and every link in it, is in the hands of whatever runs as that
 * user, its services too. A process that has only that user's rights can do
 * nothing there that they could not do themselves, wherever a link leads.
 *
 *   <dir>/.aethera-update/<id>/plan.json   which files were swapped; written
 *                                          before the first one is
 *   <dir>/.aethera-update/<id>/files/      the files before
 *   <dir>/.aethera-update/<id>/settings/   copies of CloudNet's settings and
 *                                          its database, taken while it is
 *                                          stopped: an older CloudNet may not
 *                                          read what a newer one wrote
 *
 * The folder stays after an update, so the files before are there by hand;
 * the next one replaces it. Services, templates and worlds are not touched.
 */

export const KEPT_FOLDER = ".aethera-update";
/** What CloudNet keeps at the top of its folder. */
const SETTINGS = ["config.json", "launcher.cnl"];
/** Of `local`: everything but what is large and not CloudNet's own (services and templates), or made anew (logs). */
const LOCAL_LEFT_OUT = new Set(["services", "templates", "logs"]);
/** A service may be given this long to end before CloudNet kills it; CloudNet's own default, 5 s, cuts off a world's save. */
export const SERVICE_STOP_SECONDS = 60;
const CONFIG_MAX_BYTES = 1024 * 1024;
const PLAN_MAX_BYTES = 64 * 1024;

async function there(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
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
  for (const one of await readdir(path.join(dir, "local")).catch(() => [])) {
    if (!LOCAL_LEFT_OUT.has(one)) found.push(`local/${one}`);
  }
  // The modules' own settings: modules/<name>/, beside the jars.
  for (const one of await readdir(path.join(dir, "modules"), { withFileTypes: true }).catch(() => [])) {
    if (one.isDirectory()) found.push(`modules/${one.name}`);
  }
  return found;
}

const keptAt = (dir: string, id: string) => {
  if (!isUpdateId(id)) throw new Error("Not an update's id");
  return path.join(dir, KEPT_FOLDER, id);
};

/** Puts `files` (from `staged`, one name each) in the place of CloudNet's, and keeps what was there. CloudNet is stopped. */
export async function swapIn(o: { dir: string; staged: string; id: string; files: readonly PlacedFile[] }): Promise<void> {
  const kept = keptAt(o.dir, o.id);
  await rm(path.join(o.dir, KEPT_FOLDER), { recursive: true, force: true });
  await mkdir(path.join(kept, "files"), { recursive: true, mode: 0o700 });
  for (const one of await settingsIn(o.dir)) {
    await cp(path.join(o.dir, one), path.join(kept, "settings", one), {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      errorOnExist: true,
    });
  }
  // A module that is not there (the owner took the Bridge out) stays out.
  const files: PlacedFile[] = [];
  for (const file of o.files) if (await there(path.join(o.dir, file.path))) files.push(file);
  for (const file of files) {
    const next = `${path.join(o.dir, file.path)}.aethera-new`;
    await rm(next, { recursive: true, force: true });
    await copyFile(path.join(o.staged, placedName(file)), next, constants.COPYFILE_EXCL);
    const handle = await open(next, "r+");
    try {
      await handle.chmod(0o644);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  await writeFile(path.join(kept, "plan.json"), JSON.stringify(files.map((f) => f.path)), { flag: "wx", mode: 0o600, flush: true });
  await syncFolder(kept);
  for (const file of files) {
    const at = path.join(o.dir, file.path);
    await rename(at, path.join(kept, "files", placedName(file)));
    await rename(`${at}.aethera-new`, at);
  }
  await syncFolder(o.dir);
}

/**
 * Puts everything back as it was before the swap of `id`: nothing when that
 * never began. Safe to run again after it was cut short: what is back
 * already is not in the kept folder any more.
 */
export async function swapBack(o: { dir: string; id: string }): Promise<void> {
  const kept = keptAt(o.dir, o.id);
  const plan = path.join(kept, "plan.json");
  if (!(await there(plan))) return;
  const files: unknown = JSON.parse(await readAtMost(plan, PLAN_MAX_BYTES));
  if (!Array.isArray(files)) throw new Error("The update's plan cannot be read");
  for (const one of files) {
    const at = path.join(o.dir, String(one));
    const before = path.join(kept, "files", path.basename(String(one)));
    if (await there(before)) await rename(before, at);
    await rm(`${at}.aethera-new`, { recursive: true, force: true });
  }
  const restore = async (relative: string) => {
    const from = path.join(kept, "settings", relative);
    const to = path.join(o.dir, relative);
    await rm(to, { recursive: true, force: true });
    await rename(from, to);
  };
  for (const one of SETTINGS) if (await there(path.join(kept, "settings", one))) await restore(one);
  for (const top of ["local", "modules"]) {
    for (const one of await readdir(path.join(kept, "settings", top)).catch(() => [])) await restore(`${top}/${one}`);
  }
  await syncFolder(o.dir);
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
  const next = `${file}.aethera-new`;
  await rm(next, { recursive: true, force: true });
  await writeFile(next, `${JSON.stringify({ ...config, processTerminationTimeoutSeconds: SERVICE_STOP_SECONDS }, null, 2)}\n`, {
    flag: "wx",
    mode: (await lstat(file)).mode & 0o777,
    flush: true,
  });
  await rename(next, file);
  return true;
}
