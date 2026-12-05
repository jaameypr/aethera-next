import type { LocalHostDeps } from "./deps";
import {
  listDetailedInside,
  moveInside,
  openForReplaceInside,
  removeInside,
} from "./contained-file";
import { HostError } from "../errors";
import { assertPlainName, assertServerRef } from "../paths";
import type { AddonFile, AddonKind, HostAddons, ServerRef } from "../types";

/**
 * Mods, plugins and datapacks: files in one folder each. One that is switched
 * off lies in the subfolder ".disabled", where the game does not look.
 *
 * A link in the server's folder is never followed (see contained-file):
 * neither one that stands for an add-on folder, nor one that stands for an
 * add-on. An add-on that is a link is listed and can be removed, as the link
 * it is.
 */

const ADDON_DIRS: Record<AddonKind, readonly string[]> = {
  mods: ["mods"],
  plugins: ["plugins"],
  datapacks: ["world", "datapacks"],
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

async function listEntries(
  root: string,
  folder: readonly string[],
  enabled: boolean,
): Promise<AddonFile[]> {
  const entries: AddonFile[] = [];
  let dirEntries;
  try {
    // Each name as what it is by itself: a link is not looked through.
    dirEntries = await listDetailedInside(root, folder);
  } catch {
    return entries;
  }
  if (!dirEntries) return entries;

  for (const entry of dirEntries) {
    if (entry.name === DISABLED || entry.name.startsWith(".")) continue;
    entries.push({
      name: entry.name.replace(/\.[^.]+$/, ""),
      filename: entry.name,
      size: entry.kind === "file" ? entry.size : 0,
      modifiedAt: entry.modifiedAt,
      enabled,
    });
  }

  return entries;
}

export function createLocalAddons(deps: LocalHostDeps): HostAddons {
  /** The server's folder, and the add-on folder of a kind inside it. */
  function addonDir(server: ServerRef, kind: AddonKind) {
    assertServerRef(server);
    if (!Object.hasOwn(ADDON_DIRS, kind)) {
      throw new HostError("INVALID_NAME", "Not a kind of add-on");
    }
    return {
      root: deps.storage.getServerDataPath(server.projectKey, server.identifier),
      active: ADDON_DIRS[kind],
      disabled: [...ADDON_DIRS[kind], DISABLED],
    };
  }

  return {
    async list(server, kind) {
      const dir = addonDir(server, kind);
      const active = await listEntries(dir.root, dir.active, true);
      const disabled = await listEntries(dir.root, dir.disabled, false);
      return [...active, ...disabled].sort((a, b) => a.name.localeCompare(b.name));
    },

    async upload(server, kind, filename, data) {
      const dir = addonDir(server, kind);
      const name = addonName(filename);

      const handle = await openForReplaceInside(dir.root, [...dir.active, name]);
      try {
        await handle.writeFile(data);
        const s = await handle.stat();
        return {
          name: name.replace(/\.[^.]+$/, ""),
          filename: name,
          size: s.size,
          modifiedAt: s.mtime.getTime(),
          enabled: true,
        };
      } finally {
        await handle.close();
      }
    },

    async remove(server, kind, filename) {
      const dir = addonDir(server, kind);
      const name = addonName(filename);

      // It is in one of the two places.
      for (const folder of [dir.active, dir.disabled]) {
        try {
          await removeInside(dir.root, [...folder, name]);
        } catch {
          /* ignore */
        }
      }
    },

    async setEnabled(server, kind, filename, enabled) {
      const dir = addonDir(server, kind);
      const name = addonName(filename);

      const from = enabled ? dir.disabled : dir.active;
      const to = enabled ? dir.active : dir.disabled;

      await moveInside(dir.root, [...from, name], [...to, name]);
    },
  };
}
