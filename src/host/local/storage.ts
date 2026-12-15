import { lstat, mkdir, stat, rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { removeInside, sizeInside } from "./contained-file";

// ---------------------------------------------------------------------------
// Base directories (resolved to absolute paths)
// ---------------------------------------------------------------------------

export function getDataDir(): string {
  if (process.env.AETHERA_DATA_DIR) {
    return path.resolve(process.env.AETHERA_DATA_DIR);
  }
  return path.resolve(process.cwd(), ".aethera", "run");
}

export function getBackupDir(): string {
  if (process.env.AETHERA_BACKUP_DIR) {
    return path.resolve(process.env.AETHERA_BACKUP_DIR);
  }
  return path.resolve(process.cwd(), ".aethera", "backup");
}

export function getUploadDir(): string {
  if (process.env.AETHERA_WORLD_UPLOAD_DIR) {
    return path.resolve(process.env.AETHERA_WORLD_UPLOAD_DIR);
  }
  return path.resolve(process.cwd(), ".aethera", "world_upload");
}

// ---------------------------------------------------------------------------
// Per-server helpers
// ---------------------------------------------------------------------------

export function getServerDataPath(projectKey: string, identifier: string): string {
  return path.resolve(getDataDir(), `${projectKey}-${identifier}`);
}

/**
 * Whether the server may use the folder of the older naming, `<identifier>`:
 * asked only when that folder is there and the server's own is not. Whoever
 * knows the servers of the host answers it (see LocalHostDeps.olderFolder).
 */
export type OlderFolderCheck = () => Promise<boolean>;

const never: OlderFolderCheck = async () => false;

const exists = (dir: string) =>
  stat(dir).then(
    () => true,
    () => false,
  );

/** The older folder of the server, if it has one and may use it; otherwise null. */
async function olderFolder(
  projectKey: string,
  identifier: string,
  mayUse: OlderFolderCheck,
): Promise<string | null> {
  if (await exists(getServerDataPath(projectKey, identifier))) return null;
  const older = path.resolve(getDataDir(), identifier);
  if (!(await exists(older))) return null;
  return (await mayUse()) ? older : null;
}

/** The server's folder: `<project>-<identifier>`, or its folder of the older naming. */
export async function resolveServerDataPath(
  projectKey: string,
  identifier: string,
  mayUseOlder: OlderFolderCheck = never,
): Promise<string> {
  return (
    (await olderFolder(projectKey, identifier, mayUseOlder)) ??
    getServerDataPath(projectKey, identifier)
  );
}

/**
 * Makes sure the server's folder is there and belongs to the game's user. A
 * folder of the older naming that the server may use is renamed to the new
 * name first. Without a check nothing of the older naming is used.
 *
 * For a new server (`newServer`) a folder that is there already belongs to
 * no server (one that was deleted left it): it is moved aside, never used,
 * never removed, and the new server starts with an empty folder.
 */
export async function ensureServerDir(
  projectKey: string,
  identifier: string,
  mayUseOlder: OlderFolderCheck = never,
  options: {
    newServer?: boolean;
    /** Told the name in the data folder that a folder a deleted server left was moved to. */
    onMovedAside?: (folder: string) => void;
  } = {},
): Promise<void> {
  const newDir = getServerDataPath(projectKey, identifier);
  if (options.newServer && (await lstat(newDir).catch(() => null))) {
    const time = new Date().toISOString().replace(/[:.]/g, "-");
    // No server's folder can start with a dot.
    const aside = path.join(path.dirname(newDir), `.orphaned-${path.basename(newDir)}-${time}`);
    await rename(newDir, aside);
    console.log(`[storage] ${newDir} belonged to no server and was moved to ${aside}`);
    options.onMovedAside?.(path.basename(aside));
  }
  const older = await olderFolder(projectKey, identifier, mayUseOlder);
  if (older) {
    await rename(older, newDir);
    console.log(`[storage] Migrated server dir: ${identifier} → ${projectKey}-${identifier}`);
  }
  await mkdir(newDir, { recursive: true });
  try { await promisify(execFile)("chown", ["-R", "1000:1000", newDir]); } catch {}
}

/**
 * Removes the server's folder: the one resolveServerDataPath names, nothing
 * else. What is in it is removed one name at a time through the open folders
 * (see contained-file): a link is removed as the link it is.
 */
export async function deleteServerDir(
  projectKey: string,
  identifier: string,
  mayUseOlder: OlderFolderCheck = never,
): Promise<void> {
  await removeInside(await resolveServerDataPath(projectKey, identifier, mayUseOlder), []);
}

export async function getServerDirSize(
  projectKey: string,
  identifier: string,
  mayUseOlder: OlderFolderCheck = never,
): Promise<number> {
  // What a server's backups are held to: a folder too deep to measure is
  // refused, not counted short.
  return sizeInside(await resolveServerDataPath(projectKey, identifier, mayUseOlder), {
    strict: true,
  });
}
