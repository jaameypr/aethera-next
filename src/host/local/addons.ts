import { Readable } from "node:stream";
import type { LocalHostDeps } from "./deps";
import {
  listDetailedInside,
  lookInside,
  missingError,
  moveInside,
  openForReplaceInside,
  removeInside,
  replaceFileInside,
  serverOwner,
} from "./contained-file";
import { HostError } from "../errors";
import { ADDONS_LIST_MAX, LISTING_MAX_BYTES } from "../limits";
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

/** The add-ons in one folder, at most `max` of them, and no more JSON than `bytes`. */
async function listEntries(
  root: string,
  folder: readonly string[],
  enabled: boolean,
  budget: { max: number; bytes: number },
): Promise<AddonFile[]> {
  const entries: AddonFile[] = [];
  let dirEntries;
  try {
    // Each name as what it is by itself: a link is not looked through.
    dirEntries = await listDetailedInside(
      root,
      folder,
      (entry) => entry.name !== DISABLED && !entry.name.startsWith("."),
      budget.max,
    );
  } catch {
    return entries;
  }
  if (!dirEntries) return entries;

  for (const entry of dirEntries) {
    const addon: AddonFile = {
      name: entry.name.replace(/\.[^.]+$/, ""),
      filename: entry.name,
      size: entry.kind === "file" ? entry.size : 0,
      modifiedAt: entry.modifiedAt,
      enabled,
    };
    const cost = Buffer.byteLength(JSON.stringify(addon)) + 1;
    if (cost > budget.bytes) break;
    budget.bytes -= cost;
    entries.push(addon);
  }

  return entries;
}

/**
 * The add-ons of the folder `active` (switched on) and of its ".disabled"
 * (switched off): at most `max` together, and no more of either folder is
 * read than that.
 */
export async function addonsWithin(
  root: string,
  active: readonly string[],
  max = ADDONS_LIST_MAX,
): Promise<AddonFile[]> {
  const budget = { max, bytes: LISTING_MAX_BYTES - 2 };
  const on = await listEntries(root, active, true, budget);
  budget.max = max - on.length;
  const off = budget.max > 0 ? await listEntries(root, [...active, DISABLED], false, budget) : [];
  return [...on, ...off].sort((a, b) => a.name.localeCompare(b.name));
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
      return addonsWithin(dir.root, dir.active);
    },

    async upload(server, kind, filename, data) {
      const dir = addonDir(server, kind);
      const name = addonName(filename);

      // The add-on folder it makes and the add-on are the game's: a plugin
      // writes its data next to itself.
      const handle = await openForReplaceInside(dir.root, [...dir.active, name], {
        owner: await serverOwner(dir.root),
      });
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

    async uploadStream(server, kind, filename, data) {
      const source = Readable.fromWeb(data as unknown as Parameters<typeof Readable.fromWeb>[0]);
      try {
        const dir = addonDir(server, kind);
        const name = addonName(filename);
        const segments = [...dir.active, name];
        // Into a new file beside it, which takes the name once all of it is
        // there: the add-on before stays whole when the stream fails.
        await replaceFileInside(dir.root, segments, source, { owner: await serverOwner(dir.root) });
        const seen = await lookInside(dir.root, segments);
        if (seen?.kind !== "file") throw missingError(segments);
        return {
          name: name.replace(/\.[^.]+$/, ""),
          filename: name,
          size: seen.stats.size,
          modifiedAt: seen.stats.mtime.getTime(),
          enabled: true,
        };
      } finally {
        // Read to its end, or let go of where it stopped.
        source.destroy();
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

      await moveInside(dir.root, [...from, name], [...to, name], { owner: await serverOwner(dir.root) });
    },
  };
}
