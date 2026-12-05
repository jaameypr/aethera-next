import { lstat, mkdir, stat, readdir, rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { removeInside } from "./contained-file";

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
 * name first. Without a check (a new server) nothing is ever renamed.
 */
export async function ensureServerDir(
  projectKey: string,
  identifier: string,
  mayUseOlder: OlderFolderCheck = never,
): Promise<void> {
  const newDir = getServerDataPath(projectKey, identifier);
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
  return sumDirSize(await resolveServerDataPath(projectKey, identifier, mayUseOlder));
}

// ---------------------------------------------------------------------------
// Internal utilities
// ---------------------------------------------------------------------------

async function sumDirSize(dir: string): Promise<number> {
  let total = 0;

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await sumDirSize(fullPath);
    } else {
      try {
        // Of the name itself: a link in a server's folder may point anywhere.
        const s = await lstat(fullPath);
        total += s.size;
      } catch {
        // file may have been removed between readdir and stat
      }
    }
  }

  return total;
}
