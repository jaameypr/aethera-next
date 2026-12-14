import { readdir } from "node:fs/promises";
import path from "node:path";
import { FIREWALL_DIR } from "../rules/firewall";
import { sizeInside } from "./contained-file";
import { getDataDir } from "./storage";

/**
 * Where the panel keeps files on their way into a server (see panel-store),
 * the router's folder of hostname routing, and the folder the runner shares
 * with the node's firewall: no server's.
 */
const PANEL_FOLDERS = new Set([".mrpack-uploads", ".uploads-in-pieces", ".aethera-router", FIREWALL_DIR]);

export interface DataFolder {
  name: string;
  /** null: its size could not be read. */
  bytes: number | null;
}

/**
 * The folders of the data folder that are not in `claimed` (the folders of
 * the servers of this machine), with their size: what a deleted server left,
 * or a folder moved aside. A link is no folder; files are left out. Sorted by
 * name.
 */
export async function listDataFolders(claimed: ReadonlySet<string>): Promise<DataFolder[]> {
  const root = path.resolve(getDataDir());
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink())
    .map((e) => e.name)
    .filter((name) => !claimed.has(name) && !PANEL_FOLDERS.has(name))
    .sort();
  const found: DataFolder[] = [];
  for (const name of names) {
    let bytes: number | null;
    try {
      bytes = await sizeInside(path.join(root, name), { strict: true });
    } catch {
      bytes = null;
    }
    found.push({ name, bytes });
  }
  return found;
}
