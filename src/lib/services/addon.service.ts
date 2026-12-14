import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { hostFor, serverRef } from "@/lib/hosts";
import { assertNotMoving, whileWriting } from "@/lib/services/server-move-gate";
import type { AddonFile, AddonKind } from "@/host/types";
import { ADDON_MAX_BYTES } from "@/host/limits";
import { HttpError } from "@/lib/api/errors";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AddonEntry {
  name: string;
  filename: string;
  size: number;
  modifiedAt: Date;
  enabled: boolean;
  /** The PROXY mod of a routed server: the panel keeps it, it is not removed or switched off. */
  keptByRouting?: boolean;
}

export const KEPT_BY_ROUTING = "Kept by routing";

/** Whether this jar is the PROXY mod routing keeps on the server. */
function isKeptJar(server: Pick<IServer, "route">, kind: AddonKind, filename: string): boolean {
  const route = server.route;
  if (kind !== "mods" || !route?.modFile) return false;
  return (route.proxy === "fabric" || route.proxy === "neoforge") && route.modFile === filename;
}

function refuseKept(server: Pick<IServer, "route">, kind: AddonKind, filename: string): void {
  if (isKeptJar(server, kind, filename)) throw new HttpError(409, KEPT_BY_ROUTING, "KEPT_BY_ROUTING");
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

export const NOT_STOPPED_TEXT = "Server must be stopped for this operation";

/** The server is not stopped. A plain error as ever: the add-on routes answer it with its text. */
export class ServerNotStoppedError extends Error {
  constructor() {
    super(NOT_STOPPED_TEXT);
  }
}

async function requireStopped(serverId: string): Promise<IServer> {
  await connectDB();
  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  // Stopped, but on its way to another host: its folder is being copied.
  assertNotMoving(server);
  if (server.status !== "stopped") {
    throw new ServerNotStoppedError();
  }
  return server;
}

async function getServerDoc(serverId: string): Promise<IServer> {
  await connectDB();
  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  return server;
}

function toEntry(file: AddonFile): AddonEntry {
  return {
    name: file.name,
    filename: file.filename,
    size: file.size,
    modifiedAt: new Date(file.modifiedAt),
    enabled: file.enabled,
  };
}

// The add-on folders are on the server's host. An add-on is named by its file
// name; the host refuses a name that is anything else.

async function listAddons(serverId: string, kind: AddonKind): Promise<AddonEntry[]> {
  const server = await getServerDoc(serverId);
  const files = await hostFor(server).addons.list(serverRef(server), kind);
  return files.map((file) => {
    const entry = toEntry(file);
    return isKeptJar(server, kind, file.filename) ? { ...entry, keptByRouting: true } : entry;
  });
}

/**
 * Why a server's loader does not take this kind of add-on (the text to show),
 * or null when it does. Datapacks fit every server.
 */
export function addonKindFits(
  server: Pick<IServer, "modLoader" | "serverType">,
  kind: AddonKind,
): string | null {
  if (kind === "mods") {
    const effectiveType = server.modLoader ?? server.serverType ?? "";
    return ["forge", "fabric"].includes(effectiveType) ? null : "Mods sind nur für Forge/Fabric-Server verfügbar";
  }
  if (kind === "plugins") {
    return ["paper", "spigot", "purpur"].includes(server.modLoader ?? "")
      ? null
      : "Plugins sind nur für Paper/Spigot/Purpur-Server verfügbar";
  }
  return null;
}

/** The refusal for an add-on above the limit. */
export function addonTooLarge(): HttpError {
  return new HttpError(413, `An add-on may be at most ${ADDON_MAX_BYTES / 1024 / 1024} MB`, "ADDON_TOO_LARGE");
}

/**
 * Puts an add-on's bytes in the server's folder for its kind. The server must
 * be stopped. `userId` is the user whose upload it is.
 */
export async function uploadAddonBytes(
  serverId: string,
  kind: AddonKind,
  filename: string,
  data: Uint8Array,
  userId?: string,
): Promise<AddonEntry> {
  // A move marked meanwhile waits for it to end (whileWriting).
  return whileWriting(serverId, async () => {
    const server = await requireStopped(serverId);
    if (data.byteLength > ADDON_MAX_BYTES) throw addonTooLarge();
    const by = userId === undefined ? undefined : { userId };
    return toEntry(await hostFor(server).addons.upload(serverRef(server), kind, filename, data, by));
  });
}

/**
 * The same, from a stream of `size` bytes (at most ADDON_MAX_BYTES), read one
 * piece after the other on its way to the server's host: never held whole.
 * The stream is let go of however this ends.
 */
export async function uploadAddonStream(
  serverId: string,
  kind: AddonKind,
  filename: string,
  data: ReadableStream<Uint8Array>,
  size: number,
  userId?: string,
): Promise<AddonEntry> {
  let handed = false;
  try {
    // A move marked meanwhile waits for it to end (whileWriting).
    return await whileWriting(serverId, async () => {
      const server = await requireStopped(serverId);
      if (size > ADDON_MAX_BYTES) throw addonTooLarge();
      const by = userId === undefined ? undefined : { userId };
      handed = true;
      return toEntry(await hostFor(server).addons.uploadStream(serverRef(server), kind, filename, data, by));
    });
  } finally {
    // The host lets go of what it was given; what it was not given is let go of here.
    if (!handed) await data.cancel().catch(() => {});
  }
}

async function uploadAddon(serverId: string, kind: AddonKind, file: File): Promise<AddonEntry> {
  if (file.size > ADDON_MAX_BYTES) throw addonTooLarge();
  return uploadAddonBytes(serverId, kind, file.name, new Uint8Array(await file.arrayBuffer()));
}

async function deleteAddon(
  serverId: string,
  kind: AddonKind,
  filename: string,
): Promise<void> {
  await whileWriting(serverId, async () => {
    const server = await requireStopped(serverId);
    refuseKept(server, kind, filename);
    await hostFor(server).addons.remove(serverRef(server), kind, filename);
  });
}

async function setAddonEnabled(
  serverId: string,
  kind: AddonKind,
  filename: string,
  enabled: boolean,
): Promise<void> {
  await whileWriting(serverId, async () => {
    const server = await requireStopped(serverId);
    if (!enabled) refuseKept(server, kind, filename);
    await hostFor(server).addons.setEnabled(serverRef(server), kind, filename, enabled);
  });
}

// ---------------------------------------------------------------------------
// Mods
// ---------------------------------------------------------------------------

export async function listMods(serverId: string): Promise<AddonEntry[]> {
  return listAddons(serverId, "mods");
}

export async function uploadMod(serverId: string, file: File): Promise<AddonEntry> {
  return uploadAddon(serverId, "mods", file);
}

export async function deleteMod(serverId: string, filename: string): Promise<void> {
  return deleteAddon(serverId, "mods", filename);
}

export async function excludeMod(serverId: string, filename: string): Promise<void> {
  return setAddonEnabled(serverId, "mods", filename, false);
}

export async function includeMod(serverId: string, filename: string): Promise<void> {
  return setAddonEnabled(serverId, "mods", filename, true);
}

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

export async function listPlugins(serverId: string): Promise<AddonEntry[]> {
  return listAddons(serverId, "plugins");
}

export async function uploadPlugin(serverId: string, file: File): Promise<AddonEntry> {
  return uploadAddon(serverId, "plugins", file);
}

export async function deletePlugin(serverId: string, filename: string): Promise<void> {
  return deleteAddon(serverId, "plugins", filename);
}

// ---------------------------------------------------------------------------
// Datapacks
// ---------------------------------------------------------------------------

export async function listDatapacks(serverId: string): Promise<AddonEntry[]> {
  return listAddons(serverId, "datapacks");
}

export async function uploadDatapack(serverId: string, file: File): Promise<AddonEntry> {
  return uploadAddon(serverId, "datapacks", file);
}

export async function deleteDatapack(serverId: string, filename: string): Promise<void> {
  return deleteAddon(serverId, "datapacks", filename);
}

export async function activateDatapack(serverId: string, filename: string): Promise<void> {
  return setAddonEnabled(serverId, "datapacks", filename, true);
}

export async function deactivateDatapack(serverId: string, filename: string): Promise<void> {
  return setAddonEnabled(serverId, "datapacks", filename, false);
}
