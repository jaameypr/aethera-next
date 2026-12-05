import { readdir, stat, mkdir, rm, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LocalHostDeps } from "./deps";
import { HostError } from "../errors";
import { assertPlainName, assertServerRef } from "../paths";
import type { AddonFile, AddonKind, HostAddons, ServerRef } from "../types";

/**
 * Mods, plugins and datapacks: files in one folder each. One that is switched
 * off lies in the subfolder ".disabled", where the game does not look.
 */

const ADDON_DIRS: Record<AddonKind, string> = {
  mods: "mods",
  plugins: "plugins",
  datapacks: path.join("world", "datapacks"),
};

const DISABLED = ".disabled";

/**
 * An add-on is named by its file name, nothing else. A name with a path in
 * it would reach out of the add-on folder; one that starts with a dot is
 * never listed, and ".disabled" is the folder of everything switched off.
 */
function addonName(filename: unknown): string {
  const name = assertPlainName(filename, "Add-on name");
  if (name.startsWith(".")) {
    throw new HostError("INVALID_NAME", "Add-on name must be a plain file name");
  }
  return name;
}

async function listEntries(dir: string, enabled: boolean): Promise<AddonFile[]> {
  const entries: AddonFile[] = [];
  let dirEntries;
  try {
    dirEntries = await readdir(dir, { withFileTypes: true });
  } catch {
    return entries;
  }

  for (const entry of dirEntries) {
    if (entry.name === DISABLED || entry.name.startsWith(".")) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      const s = await stat(fullPath);
      entries.push({
        name: entry.name.replace(/\.[^.]+$/, ""),
        filename: entry.name,
        size: entry.isDirectory() ? 0 : s.size,
        modifiedAt: s.mtime.getTime(),
        enabled,
      });
    } catch {
      // entry may have been removed
    }
  }

  return entries;
}

export function createLocalAddons(deps: LocalHostDeps): HostAddons {
  function addonDir(server: ServerRef, kind: AddonKind): string {
    assertServerRef(server);
    if (!Object.hasOwn(ADDON_DIRS, kind)) {
      throw new HostError("INVALID_NAME", "Not a kind of add-on");
    }
    return path.join(
      deps.storage.getServerDataPath(server.projectKey, server.identifier),
      ADDON_DIRS[kind],
    );
  }

  return {
    async list(server, kind) {
      const dir = addonDir(server, kind);
      const active = await listEntries(dir, true);
      const disabled = await listEntries(path.join(dir, DISABLED), false);
      return [...active, ...disabled].sort((a, b) => a.name.localeCompare(b.name));
    },

    async upload(server, kind, filename, data) {
      const dir = addonDir(server, kind);
      const name = addonName(filename);
      await mkdir(dir, { recursive: true });

      const destPath = path.join(dir, name);
      await writeFile(destPath, data);

      const s = await stat(destPath);
      return {
        name: name.replace(/\.[^.]+$/, ""),
        filename: name,
        size: s.size,
        modifiedAt: s.mtime.getTime(),
        enabled: true,
      };
    },

    async remove(server, kind, filename) {
      const dir = addonDir(server, kind);
      const name = addonName(filename);

      // It is in one of the two places.
      try {
        await rm(path.join(dir, name), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      try {
        await rm(path.join(dir, DISABLED, name), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },

    async setEnabled(server, kind, filename, enabled) {
      const activeDir = addonDir(server, kind);
      const name = addonName(filename);
      const disabledDir = path.join(activeDir, DISABLED);

      const srcDir = enabled ? disabledDir : activeDir;
      const destDir = enabled ? activeDir : disabledDir;

      await mkdir(destDir, { recursive: true });
      await rename(path.join(srcDir, name), path.join(destDir, name));
    },
  };
}
