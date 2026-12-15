"use server";

import { revalidatePath } from "next/cache";
import mongoose from "mongoose";
import { requireSession } from "@/lib/auth/guards";
import { assertNotInMaintenance } from "@/lib/services/maintenance";
import { connectDB } from "@/lib/db/connection";
import { ServerModel } from "@/lib/db/models/server";
import {
  startServer,
  stopServer,
  recreateServer,
  deleteServer,
  updateServer,
  createServer,
  getServer,
  fetchLogs,
  sendConsoleCommand,
  publishedPortInUse,
  type LogEntry,
  type ServerCreateInput,
} from "@/lib/services/server.service";
import {
  listBlueprints,
  createBlueprint,
  deleteBlueprint,
  updateBlueprint,
  initializeBlueprint,
  assertMayClaimBlueprint,
  type IBlueprint,
} from "@/lib/services/blueprint.service";
import {
  assertMayChangeServerAccess,
  assertServerPermission,
  canAccessServer,
} from "@/lib/services/server-access";
import { assertProjectAdmin } from "@/lib/services/project-access";
import { changingMembers } from "@/lib/services/access-turns";
import { createRefusalOf, type CreateRefusal } from "@/lib/routing/refusals";
import { isRouteNameFree } from "@/lib/routing/server-routing.service";
import { normaliseRouteName } from "@/host/rules/routing";
import type { PortProtocol } from "@/host/rules/ports";
import { hostsOpenTo, placementFor, type HostChoice } from "@/lib/nodes/node.service";

/**
 * A server made. `folderMovedAside` names the folder a deleted server left
 * under its name, which its host moved aside: the wizard tells the creator.
 */
type CreatedServerView = { serverId: string; folderMovedAside?: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function revalidateServer(serverId: string, projectKey?: string) {
  revalidatePath(`/servers/${serverId}`);
  if (projectKey) {
    revalidatePath(`/projects/${projectKey}`);
    revalidatePath(`/projects/${projectKey}/servers`);
  }
  revalidatePath("/dashboard");
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Creates a server. A refusal about how players connect (the route name, the
 * host's routing) comes back as `{ refusal: code }`, so the wizard shows it in
 * the user's language; every other failure throws.
 */
export async function createServerAction(data: {
  projectKey: string;
  input: ServerCreateInput;
  autoStartNow?: boolean;
}): Promise<CreatedServerView | CreateRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    // Everyone else in the project gets a server by claiming a blueprint,
    // which limits its RAM and CPU (see initializeBlueprintAction).
    await assertProjectAdmin(data.projectKey, session.userId);

    const server = await createServer(data.projectKey, data.input, session.userId);
    const serverId = String(server._id);

    if (data.autoStartNow) {
      try {
        await startServer(serverId, session.userId);
      } catch {
        // server created but start failed — non-fatal
      }
    }

    revalidateServer(serverId, data.projectKey);
    return { serverId, ...(server.folderMovedAside ? { folderMovedAside: server.folderMovedAside } : {}) };
  } catch (err) {
    const refusal = createRefusalOf(err);
    if (refusal) return refusal;
    throw new Error(
      publicErrorMessage(err, "Failed to create server"),
    );
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
//
// What follows the lookup goes by the server's own id, not by the one that was
// sent: an operation is held by the id's text, and the database also finds a
// server by its id in upper-case hex, or in a list.
// ---------------------------------------------------------------------------

export async function startServerAction(data: {
  serverId: string;
}): Promise<{ containerId: string }> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const server = await getServer(data.serverId);
    if (!server) throw new Error("Server not found");
    const serverId = String(server._id);
    await assertServerPermission(server, session.userId, "server.start");

    const result = await startServer(serverId, session.userId);
    revalidateServer(serverId, server.projectKey);
    return result;
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to start server"),
    );
  }
}

export async function stopServerAction(data: {
  serverId: string;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const server = await getServer(data.serverId);
    if (!server) throw new Error("Server not found");
    const serverId = String(server._id);
    await assertServerPermission(server, session.userId, "server.stop");
    await stopServer(serverId, session.userId);
    revalidateServer(serverId, server?.projectKey);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to stop server"),
    );
  }
}

export async function recreateServerAction(data: {
  serverId: string;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const server = await getServer(data.serverId);
    if (!server) throw new Error("Server not found");
    const serverId = String(server._id);
    await assertServerPermission(server, session.userId, "server.start");
    await recreateServer(serverId, session.userId);
    revalidateServer(serverId, server?.projectKey);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to recreate server"),
    );
  }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function deleteServerAction(data: {
  serverId: string;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const server = await getServer(data.serverId);
    if (!server) throw new Error("Server not found");
    const serverId = String(server._id);
    await assertServerPermission(server, session.userId, "server.settings");
    await deleteServer(serverId, session.userId);
    revalidateServer(serverId, server.projectKey);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to delete server"),
    );
  }
}

export async function updateServerAction(data: {
  serverId: string;
  patch: Record<string, unknown>;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const server = await getServer(data.serverId);
    if (!server) throw new Error("Server not found");
    const serverId = String(server._id);
    await assertServerPermission(server, session.userId, "server.settings");
    const updated = await updateServer(serverId, data.patch);
    revalidateServer(serverId, updated.projectKey);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to update server"),
    );
  }
}

// ---------------------------------------------------------------------------
// Console & Logs
// ---------------------------------------------------------------------------

export async function sendConsoleCommandAction(data: {
  serverId: string;
  command: string;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const server = await getServer(data.serverId);
    if (!server) throw new Error("Server not found");
    const serverId = String(server._id);
    await assertServerPermission(server, session.userId, "server.console");
    await sendConsoleCommand(serverId, data.command);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to send command"),
    );
  }
}

export async function fetchLogsAction(data: {
  serverId: string;
  lines?: number;
}): Promise<LogEntry[]> {
  const session = await requireSession();

  try {
    // Same gate as GET /api/servers/[id]/logs and the log stream.
    const server = await getServer(data.serverId);
    if (!server) throw new Error("Server not found");
    const serverId = String(server._id);
    if (!(await canAccessServer(server, session.userId))) {
      throw new Error("Permission denied");
    }
    return await fetchLogs(serverId, data.lines);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to fetch logs"),
    );
  }
}

// ---------------------------------------------------------------------------
// Server Access Management
// ---------------------------------------------------------------------------

/** The server the access actions are about: by an id that is text, as the API's routes take it. */
async function accessServer(serverId: unknown) {
  if (typeof serverId !== "string" || !mongoose.isValidObjectId(serverId)) throw new Error("Server not found");
  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  return server;
}

/**
 * Runs the check and the write of a change to the server's access in one turn
 * with the changes of its project's members, on the server as it is then:
 * whose access it is to change depends on them, and the write asks the server
 * alone (see access-turns).
 */
async function changingAccess(
  serverId: unknown,
  change: (server: Awaited<ReturnType<typeof accessServer>>) => Promise<void>,
): Promise<void> {
  // A server stays in its project: that much is known before the turn.
  const { _id, projectKey } = await accessServer(serverId);
  await changingMembers(projectKey, async () => change(await accessServer(serverId)));
  revalidateServer(String(_id), projectKey);
}

/** An access action's refusal as its code (see access-refusals), or the error as no more than publicErrorMessage lets out. */
function accessFailure(err: unknown, fallback: string): AccessRefusal {
  const refusal = accessRefusalOf(err);
  if (refusal) return refusal;
  throw new Error(publicErrorMessage(err, fallback));
}

/** The write found the entries no longer as checked. */
const changedMeanwhile = () =>
  new AccessRefusalError(409, "This was changed in the meantime: reload and try again", "CHANGED_MEANWHILE");

/** Gives someone access to the server: see assertMayChangeServerAccess for who may give what. */
export async function grantServerAccessAction(data: {
  serverId: string;
  userId: string;
  permissions: string[];
}): Promise<void | AccessRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();
  await connectDB();

  try {
    await changingAccess(data.serverId, async (server) => {
      const { userId, permissions, seen } = await assertMayChangeServerAccess(
        server,
        session.userId,
        data.userId,
        data.permissions,
        true,
      );
      if (!permissions || permissions.length === 0) throw new Error("Choose at least one permission");
      if (server.access?.some((a) => a.userId.toString() === userId)) {
        throw new Error("User already has access to this server");
      }

      // Only while the entries are as checked (they have none yet): two grants at once make one entry.
      const granted = await ServerModel.updateOne(
        { _id: server._id, $and: seen },
        { $push: { access: { userId, permissions } } },
      );
      if (granted.modifiedCount === 0) throw changedMeanwhile();
    });
  } catch (err) {
    return accessFailure(err, "Failed to grant access");
  }
}

/** Takes someone's access to the server away: see assertMayChangeServerAccess for whose. */
export async function removeServerMemberAction(data: {
  serverId: string;
  userId: string;
}): Promise<void | AccessRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();
  await connectDB();

  try {
    await changingAccess(data.serverId, async (server) => {
      const { userId, seen } = await assertMayChangeServerAccess(server, session.userId, data.userId);

      const result = await ServerModel.updateOne(
        { _id: server._id, $and: seen },
        { $pull: { access: { userId } } },
      );
      if (result.matchedCount === 0) throw changedMeanwhile();
    });
  } catch (err) {
    return accessFailure(err, "Failed to remove member");
  }
}

/** Changes someone's permissions on the server: see assertMayChangeServerAccess for who may give what. */
export async function updateServerAccessAction(data: {
  serverId: string;
  userId: string;
  permissions: string[];
}): Promise<void | AccessRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();
  await connectDB();

  try {
    await changingAccess(data.serverId, async (server) => {
      const { userId, permissions, seen } = await assertMayChangeServerAccess(
        server,
        session.userId,
        data.userId,
        data.permissions ?? null,
      );
      if (!server.access?.some((a) => a.userId.toString() === userId)) {
        throw new Error("Server or access entry not found");
      }

      const result = await ServerModel.updateOne(
        { _id: server._id, $and: seen },
        { $set: { "access.$[entry].permissions": permissions } },
        { arrayFilters: [{ "entry.userId": new mongoose.Types.ObjectId(userId) }] },
      );
      if (result.matchedCount === 0) throw changedMeanwhile();
    });
  } catch (err) {
    return accessFailure(err, "Failed to update access");
  }
}

// ---------------------------------------------------------------------------
// Pack Resolution
// ---------------------------------------------------------------------------

import type { IPackReference } from "@/lib/db/models/server";
import type { PackSource } from "@/lib/config/server-types";
import type { ResolvedPackInfo } from "@/lib/services/pack-resolution.service";
import { AccessRefusalError, accessRefusalOf, publicErrorMessage } from "@/lib/api/errors";
import type { AccessRefusal } from "@/lib/access-refusals";

export async function resolvePackAction(data: {
  source: PackSource;
  reference: IPackReference;
  /** Base64-encoded .mrpack file contents (for Modrinth local upload) */
  mrpackBase64?: string;
}): Promise<{ ok: true; data: ResolvedPackInfo } | { ok: false; error: string }> {
  await requireSession();

  try {
    const { resolveModrinthPack, resolveCurseForgePack, parseMrpack } =
      await import("@/lib/services/pack-resolution.service");

    if (data.source === "modrinth") {
      if (data.mrpackBase64) {
        const buf = Buffer.from(data.mrpackBase64, "base64");
        return { ok: true, data: await parseMrpack(buf) };
      }
      return { ok: true, data: await resolveModrinthPack(data.reference) };
    }

    if (data.source === "curseforge") {
      return { ok: true, data: await resolveCurseForgePack(data.reference) };
    }

    return { ok: false, error: `Unbekannte Pack-Quelle: ${data.source}` };
  } catch (err) {
    return { ok: false, error: publicErrorMessage(err, "Unbekannter Fehler beim Auflösen des Packs") };
  }
}

// ---------------------------------------------------------------------------
// Pack Mod Lookup
// ---------------------------------------------------------------------------

export interface PackModInfo {
  projectId: string;
  slug: string;
  displayName: string;
  description?: string;
  iconUrl?: string;
}

/**
 * Look up a mod by project ID or slug from Modrinth or CurseForge.
 * Returns structured metadata safe to store in additionalMods.
 */
export async function lookupPackModAction(data: {
  source: "modrinth" | "curseforge";
  query: string; // projectId or slug
}): Promise<{ ok: true; data: PackModInfo } | { ok: false; error: string }> {
  await requireSession();

  try {
    if (data.source === "modrinth") {
      const res = await fetch(`https://api.modrinth.com/v2/project/${encodeURIComponent(data.query)}`, {
        headers: { "User-Agent": "aethera-panel/1.0" },
        next: { revalidate: 60 },
      });
      if (res.status === 404) return { ok: false, error: `Modrinth-Projekt nicht gefunden: ${data.query}` };
      if (!res.ok) return { ok: false, error: `Modrinth API Fehler: ${res.status}` };
      const project = await res.json();
      if (project.project_type !== "mod") {
        return { ok: false, error: `"${project.title}" ist kein Mod (Typ: ${project.project_type})` };
      }
      return {
        ok: true,
        data: {
          projectId: project.id,
          slug: project.slug,
          displayName: project.title,
          description: project.description,
          iconUrl: project.icon_url,
        },
      };
    }

    if (data.source === "curseforge") {
      const key = process.env.CURSEFORGE_API_KEY;
      if (!key) return { ok: false, error: "CURSEFORGE_API_KEY ist nicht konfiguriert" };

      // Try numeric project ID first, then slug search
      const isNumeric = /^\d+$/.test(data.query);
      let mod: { id: number; slug: string; name: string; summary: string; logo?: { thumbnailUrl: string } } | null = null;

      if (isNumeric) {
        const res = await fetch(`https://api.curseforge.com/v1/mods/${data.query}`, {
          headers: { "x-api-key": key },
        });
        if (res.ok) {
          const body = await res.json();
          mod = body.data;
        }
      }

      if (!mod) {
        const res = await fetch(
          `https://api.curseforge.com/v1/search?gameId=432&classId=6&searchFilter=${encodeURIComponent(data.query)}&pageSize=1`,
          { headers: { "x-api-key": key } },
        );
        if (!res.ok) return { ok: false, error: `CurseForge API Fehler: ${res.status}` };
        const body = await res.json();
        if (!body.data?.length) return { ok: false, error: `CurseForge-Mod nicht gefunden: ${data.query}` };
        mod = body.data[0];
      }

      if (!mod) return { ok: false, error: `CurseForge-Mod nicht gefunden: ${data.query}` };

      return {
        ok: true,
        data: {
          projectId: String(mod.id),
          slug: mod.slug,
          displayName: mod.name,
          description: mod.summary,
          iconUrl: mod.logo?.thumbnailUrl,
        },
      };
    }

    return { ok: false, error: "Unbekannte Quelle" };
  } catch (err) {
    return { ok: false, error: publicErrorMessage(err, "Unbekannter Fehler") };
  }
}

// ---------------------------------------------------------------------------
// System Info
// ---------------------------------------------------------------------------

/**
 * The hosts a server of the project may be placed on (the wizard's host
 * step). For the project's owner and admins, who place servers.
 */
export async function listHostsAction(data: { projectKey: string }): Promise<HostChoice[]> {
  const session = await requireSession();
  await assertProjectAdmin(data.projectKey, session.userId);
  return hostsOpenTo(data.projectKey);
}

/** What the create page's port check says: all free, or the first port in use. */
export type PortCheckAnswer = { free: true } | { free: false; port: number; protocol: PortProtocol };

/**
 * Whether the ports a new server would publish are free on its host: every
 * one of them (its game port unless it is reached by name, its RCON port when
 * it has one), as the deploy would publish them. Says the first that is not.
 */
export async function checkPortAction(data: {
  projectKey: string;
  /** The game port. */
  port: number;
  rconPort?: number | null;
  /** Reached by name: it publishes no game port. */
  routed?: boolean;
  /** On a blueprint's page: the blueprint that is to be claimed. */
  blueprintId?: string;
  /** The host the server is to go to ("local" or a node's id). A blueprint's own host wins. */
  host?: string | null;
}): Promise<PortCheckAnswer> {
  const session = await requireSession();
  // Answered only for someone who may create a server in the project, or
  // claim the blueprint of it that the page is for. Either way it is the
  // quick check, which starts nothing on the host.
  let host: string | undefined;
  if (data.blueprintId !== undefined) {
    const blueprint = await assertMayClaimBlueprint(data.blueprintId, session.userId);
    if (blueprint.projectKey !== data.projectKey) throw new Error("Permission denied");
    host = blueprint.host ?? undefined;
  } else {
    await assertProjectAdmin(data.projectKey, session.userId);
    try {
      host = await placementFor(data.projectKey, data.host, { mustBeOnline: false });
    } catch (err) {
      throw new Error(publicErrorMessage(err, "Not a host of this project"));
    }
  }

  try {
    const taken = await publishedPortInUse(
      { port: data.port, rconPort: data.rconPort, routed: data.routed === true },
      host,
    );
    return taken ? { free: false, port: taken.port, protocol: taken.protocol } : { free: true };
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to check port"),
    );
  }
}

/**
 * Whether a route name is valid and free, while the user types. The wizard
 * (and the move dialog) ask for a host of the project: for its owner and
 * admins, who place servers. A server's settings ask for the server itself
 * (`serverId`): whoever may change its settings gets an answer for its own
 * host only, without the name it has now, as its save checks it. Either way
 * the answer is free or taken, nothing more.
 */
export async function checkRouteNameAction(data: {
  projectKey: string;
  name: string;
  host?: string | null;
  /** A server's settings: the server whose name is typed. Its own host is checked; `host` is not read. */
  serverId?: string;
}): Promise<boolean> {
  const session = await requireSession();

  if (data.serverId !== undefined) {
    const serverId = data.serverId;
    const server =
      typeof serverId === "string" && mongoose.isValidObjectId(serverId) ? await getServer(serverId) : null;
    // No such server, one of another project, or no right to its settings: one refusal for all.
    if (!server || server.projectKey !== data.projectKey) throw new Error("Permission denied");
    try {
      await assertServerPermission(server, session.userId, "server.settings");
    } catch {
      throw new Error("Permission denied");
    }
    const name = normaliseRouteName(data.name);
    // A name held for another project is not free; one held for this project is.
    return name !== null && (await isRouteNameFree(server.host ?? null, name, String(server._id), server.projectKey));
  }

  await assertProjectAdmin(data.projectKey, session.userId);
  let host: string | undefined;
  try {
    host = await placementFor(data.projectKey, data.host, { mustBeOnline: false });
  } catch (err) {
    throw new Error(publicErrorMessage(err, "Not a host of this project"));
  }
  const name = normaliseRouteName(data.name);
  return name !== null && (await isRouteNameFree(host, name, undefined, data.projectKey));
}

// ---------------------------------------------------------------------------
// Blueprint Actions
// ---------------------------------------------------------------------------

export async function listBlueprintsAction(data: {
  projectKey: string;
}): Promise<IBlueprint[]> {
  const session = await requireSession();
  return listBlueprints(data.projectKey, session.userId);
}

export async function createBlueprintAction(data: {
  projectKey: string;
  name: string;
  maxRam: number;
  maxCpus?: number;
  maxBackupStorageGb?: number;
  host?: string | null;
}): Promise<IBlueprint> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const blueprint = await createBlueprint(
      data.projectKey,
      {
        name: data.name,
        maxRam: data.maxRam,
        maxCpus: data.maxCpus,
        maxBackupStorageGb: data.maxBackupStorageGb,
        host: data.host,
      },
      session.userId,
    );
    revalidatePath(`/projects/${data.projectKey}`);
    return blueprint;
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to create blueprint"),
    );
  }
}

export async function deleteBlueprintAction(data: {
  blueprintId: string;
  projectKey: string;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    await deleteBlueprint(data.blueprintId, session.userId);
    revalidatePath(`/projects/${data.projectKey}`);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to delete blueprint"),
    );
  }
}

export async function updateBlueprintAction(data: {
  blueprintId: string;
  projectKey: string;
  name?: string;
  maxRam?: number;
  maxCpus?: number;
  maxBackupStorageGb?: number;
  host?: string | null;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    await updateBlueprint(
      data.blueprintId,
      {
        name: data.name,
        maxRam: data.maxRam,
        maxCpus: data.maxCpus,
        maxBackupStorageGb: data.maxBackupStorageGb,
        host: data.host,
      },
      session.userId,
    );
    revalidatePath(`/projects/${data.projectKey}`);
  } catch (err) {
    throw new Error(
      publicErrorMessage(err, "Failed to update blueprint"),
    );
  }
}

/**
 * Claims a blueprint: creates its server. As with createServerAction, a
 * refusal about how players connect comes back as `{ refusal: code }`, so the
 * wizard shows it in the user's language; every other failure throws.
 */
export async function initializeBlueprintAction(data: {
  blueprintId: string;
  projectKey: string;
  input: ServerCreateInput;
  autoStartNow?: boolean;
}): Promise<CreatedServerView | CreateRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const { serverId, folderMovedAside } = await initializeBlueprint(
      data.blueprintId,
      data.input,
      session.userId,
    );

    if (data.autoStartNow) {
      try {
        await startServer(serverId, session.userId);
      } catch {
        // non-fatal
      }
    }

    revalidateServer(serverId, data.projectKey);
    revalidatePath(`/projects/${data.projectKey}`);
    return { serverId, ...(folderMovedAside ? { folderMovedAside } : {}) };
  } catch (err) {
    const refusal = createRefusalOf(err);
    if (refusal) return refusal;
    throw new Error(
      publicErrorMessage(err, "Failed to initialize blueprint"),
    );
  }
}
