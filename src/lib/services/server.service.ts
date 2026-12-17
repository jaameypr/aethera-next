import "server-only";

import { isDeepStrictEqual } from "node:util";
import { connectDB } from "@/lib/db/connection";
import {
  assertNoAutopauseWhenHardened,
  assertStartAllowed,
  hostHardens,
  serverEnablesAutopause,
} from "@/lib/servers/hardening";
import { ServerModel, type IServer, type ProxyKind } from "@/lib/db/models/server";
import { BlueprintModel } from "@/lib/db/models/blueprint";
import { ProjectModel } from "@/lib/db/models/project";
import { BackupModel } from "@/lib/db/models/backup";
import {
  logAction,
  ROLE_SERVER_PERMISSIONS,
  type ProjectMemberRole,
} from "@/lib/services/project.service";
import { grantIfAbsent } from "@/lib/services/permission-grant.service";
import { changingMembers } from "@/lib/services/access-turns";
import {
  fingerprintDataDir,
  getLocalHost,
  hostFor,
  isLocalHost,
  LOCAL_HOST_ID,
  onHost,
  panelStore,
  serverRef,
} from "@/lib/hosts";
import { toContainerSpec } from "@/host/container-spec";
import { deployConfigFromDoc } from "@/lib/docker/helpers";
import { assertServerEnv } from "@/lib/docker/reserved-env";
import { containerHoldsDroppedEnv, keepIfCurrent } from "@/lib/docker/kept-container";
import { holdLifecycleOp, STOP_TIMEOUT_SECONDS } from "@/lib/docker/lifecycle-ops";
import { isContainerNotFound, syncServerStatus } from "@/lib/docker/status-sync";
import { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS } from "@/lib/docker/server-state";
import { sendServerEventToDiscordModule } from "@/lib/services/discord-module.service";

import type { ServerType, PackSource } from "@/lib/config/server-types";
import type { IPackReference } from "@/lib/db/models/server";

import { HIGHEST_JAVA_VERSION } from "@/lib/utils/java-version";
import { failureForLog } from "@/lib/utils/failure-text";
import {
  getLatestRelease,
  versionTracksLatest,
  isUpdateAvailable,
} from "@/lib/services/minecraft-version.service";
import { badRequest, HttpError, publicErrorMessage, routingNeedsUpdate, VersionUpdateAvailableError } from "@/lib/api/errors";
import {
  DEFAULT_SERVER_IMAGE,
  IMAGE_MAX_LENGTH,
  isAllowedImage,
  isImageReference,
  parseAllowedImages,
} from "@/host/rules/images";
import { assertHostReachable, isHostReachable } from "@/lib/nodes/server-guards";
import { leaveNodeListSoon } from "@/lib/nodes/leave-list";
import { isRemovedNode, placementFor } from "@/lib/nodes/node.service";
import { assertProxyKindKnown, prepareRoute, proxyKindsAfterDeploy } from "@/lib/routing/proxy";
import { hostRouting, lastRoutingState } from "@/lib/routing/routes-sync";
import { createBackupWithStrategy } from "@/lib/services/backup-strategy.service";
import { applyPropertiesBeforeStart } from "@/lib/services/server-properties.service";
import { assertPortsFree, findPortUse, isPortNumber, PORT_IN_USE, type PortUse } from "@/lib/services/port-check.service";
import {
  hostIdOf,
  isPortKeyTaken,
  keyedAs,
  keysForChange,
  keysOn,
  portsTakenFrom,
  portTakenRefusal,
  serverStarting,
  serverChanged,
} from "@/lib/services/port-reservations";
import {
  portKey,
  PORT_IN_USE_STATUS,
  PORT_RESERVED,
  publishedPorts,
  RCON_PORT_NONE_FREE,
  RCON_PORT_NONE_FREE_STATUS,
  saysPortInUse,
} from "@/host/rules/ports";
import { reserveForStart } from "@/lib/services/start-ports";
import {
  assertServerNamesFree,
  assertStillOn,
  folderKeyOf,
  IDENTIFIER_TAKEN,
  isFolderKeyTaken,
  normaliseIdentifier,
  withServerNamesLock,
} from "@/lib/services/server-folders.service";
import { assertNotRestoring } from "@/lib/services/server-restore";
import { takeKeptPack, type TakenPack } from "@/lib/services/pack-uploads.service";
import { assertNoMoveLeft, assertNotMoving, SERVER_MOVING, SERVER_MOVING_MESSAGE } from "@/lib/services/server-move-gate";
import { logTailLines } from "@/host/limits";
import {
  assertHostRoutes,
  assertRouteNameFree,
  assertRouteQuota,
  assertRouteRoom,
  assertRoutableContainer,
  holdRouteName,
  parseRouteName,
  routeKeyOf,
  syncAfterChange,
} from "@/lib/routing/server-routing.service";
import { ROUTER_PORT } from "@/host/rules/routing";
import { HARDENED_LABEL } from "@/host/rules/hardening";
import { restartPlanInfo, type RestartPlanInfo } from "@/lib/servers/restart-plan";

/** One line from the end of a server's log. */
export interface LogEntry {
  stream: "stdout" | "stderr";
  timestamp: Date | null;
  message: string;
}

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

export interface ServerCreateInput {
  name: string;
  identifier: string;
  runtime: "minecraft";
  image: string;
  tag: string;
  port: number;
  rconPort?: number;
  memory: number;
  /** CPU cores to allocate to the container (e.g. 2.0). Maps to Docker nanoCpus. */
  cpus?: number;
  /** RAM cap in MB — enforced on subsequent updateServer calls (copied from blueprint). */
  maxRamMb?: number;
  /** CPU cap — enforced on subsequent updateServer calls (copied from blueprint). */
  maxCpus?: number;
  /** Backup storage quota in GB (copied from blueprint on claim). */
  maxBackupStorageGb?: number;
  version?: string;
  /** New canonical type field — replaces modLoader for new servers */
  serverType?: ServerType;
  /** Legacy — still accepted for backward compat */
  modLoader?: IServer["modLoader"];
  /** Pack installation source */
  packSource?: PackSource;
  /** Structured pack reference (slug, projectId, fileId, etc.) */
  packReference?: IPackReference;
  /** MC version resolved from pack metadata */
  resolvedMinecraftVersion?: string;
  /** Loader type resolved from pack */
  resolvedLoader?: string;
  /** Loader version resolved from pack */
  resolvedLoaderVersion?: string;
  javaArgs?: string;
  javaVersion?: string;
  env?: Record<string, string>;
  properties?: Record<string, string>;
  /**
   * The host the server goes to: "local" (or none) for the panel's machine, a
   * node's id for a node open to the project.
   */
  host?: string;
  /**
   * Reached by hostname through the host's router instead of its own port:
   * the name in front of the host's players' domain. The host must route.
   */
  route?: { name: string };
}

/**
 * The fields of ServerCreateInput. A request is only read for these: what it
 * carries besides them (a container id, a status, who has access) is the
 * panel's to set, not the sender's.
 */
const CREATE_FIELDS = [
  "name",
  "identifier",
  "runtime",
  "image",
  "tag",
  "port",
  "rconPort",
  "memory",
  "cpus",
  "maxRamMb",
  "maxCpus",
  "maxBackupStorageGb",
  "version",
  "serverType",
  "modLoader",
  "packSource",
  "packReference",
  "resolvedMinecraftVersion",
  "resolvedLoader",
  "resolvedLoaderVersion",
  "javaArgs",
  "javaVersion",
  "env",
  "properties",
  "host",
] as const satisfies readonly (keyof ServerCreateInput)[];

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function listServers(
  projectKey: string,
  userId: string,
): Promise<IServer[]> {
  await connectDB();

  const project = await ProjectModel.findOne({ key: projectKey }).lean();
  if (!project) return [];

  const isOwner = project.owner.toString() === userId;
  const isMember = project.members.some(
    (m) => m.userId.toString() === userId,
  );
  if (!isOwner && !isMember) return [];

  return ServerModel.find({ projectKey }).sort({ name: 1 }).lean<IServer[]>();
}

export async function getServer(serverId: string): Promise<IServer | null> {
  await connectDB();
  return ServerModel.findById(serverId).lean<IServer>();
}

export const IMAGE_NOT_ALLOWED = "IMAGE_NOT_ALLOWED";
/** A server on a node was not created: its uploaded modpack file could not be passed to the node. */
export const PACK_NOT_ON_NODE = "PACK_NOT_ON_NODE";
/** A server on a node was not created: there is no uploaded modpack file of the id it named (any more). */
export const PACK_GONE = "PACK_GONE";

/**
 * A new server, or a server's new image: itzg/minecraft-server, or a
 * repository AETHERA_ALLOWED_IMAGES adds (comma-separated), written as Docker
 * reads it (lowercase, nothing around it). A node checks the same with its
 * own list.
 */
export function assertAllowedImage(image: unknown): void {
  if (!isImageReference(image, IMAGE_MAX_LENGTH)) {
    throw new HttpError(
      400,
      `"${String(image).slice(0, 100)}" is not an image name as Docker reads it: lowercase, without spaces, a digest only as @sha256:…`,
      IMAGE_NOT_ALLOWED,
    );
  }
  if (!isAllowedImage(image, parseAllowedImages(process.env.AETHERA_ALLOWED_IMAGES))) {
    throw new HttpError(
      400,
      `The image "${String(image).slice(0, 100)}" is not allowed. Allowed: ${DEFAULT_SERVER_IMAGE}, and the repositories in AETHERA_ALLOWED_IMAGES`,
      IMAGE_NOT_ALLOWED,
    );
  }
}

/**
 * The image of a server whose creator does not choose one (a claimed
 * blueprint): the configured default, as an admin's create sends it
 * (NEXT_PUBLIC_MINECRAFT_IMAGE) or this machine's preset uses it
 * (AETHERA_MINECRAFT_IMAGE), when it is allowed; else itzg/minecraft-server.
 */
export function defaultServerImage(): string {
  const allowed = parseAllowedImages(process.env.AETHERA_ALLOWED_IMAGES);
  // Named one by one, so a build sees the same value as the wizard does.
  const configured: [string, string | undefined][] = [
    ["NEXT_PUBLIC_MINECRAFT_IMAGE", process.env.NEXT_PUBLIC_MINECRAFT_IMAGE],
    ["AETHERA_MINECRAFT_IMAGE", process.env.AETHERA_MINECRAFT_IMAGE],
  ];
  for (const [name, image] of configured) {
    if (!image) continue;
    if (isImageReference(image, IMAGE_MAX_LENGTH) && isAllowedImage(image, allowed)) return image;
    console.warn(`[server] ${name} is not an allowed image, so it is not used as the default of a claimed blueprint`);
  }
  return DEFAULT_SERVER_IMAGE;
}

/**
 * A server as createServer made it. `folderMovedAside` names the folder a
 * deleted server left under its name, which its host moved aside (in the
 * host's data folder), if there was one.
 */
export type CreatedServer = IServer & { folderMovedAside?: string };

export async function createServer(
  projectKey: string,
  dataInput: ServerCreateInput,
  actorId: string,
): Promise<CreatedServer> {
  await connectDB();

  // `dataInput` is what a client sent: typed, but not checked at runtime.
  let data = Object.fromEntries(
    CREATE_FIELDS.filter((field) => dataInput[field] !== undefined).map((field) => [
      field,
      dataInput[field],
    ]),
  ) as unknown as ServerCreateInput;

  // "latest" is a sentinel: resolve it to a concrete release here (the single
  // resolution point). The wizard only ever sends version: "latest".
  if (data.version === "latest") {
    const latest = await getLatestRelease();
    data = {
      ...data,
      resolvedMinecraftVersion: latest,
      javaVersion: HIGHEST_JAVA_VERSION,
    };
  }

  assertAllowedImage(data.image);
  assertServerEnv(data.env);

  // The host: the panel's machine, or a node open to the project that is
  // there now (the server's folder is made on it).
  const host = await placementFor(projectKey, data.host);
  const { host: _asked, ...rest } = data;
  data = host ? { ...rest, host } : rest;
  // Not made with the image's autopause on a host that hardens: it could never start there.
  await assertNoAutopauseWhenHardened(data as unknown as Partial<IServer>, host);

  // Whatever the page checked before: the identifier is one the wizard
  // allows, and no other server of the host has, or may have, the folder and
  // container name it gives.
  data = { ...data, identifier: normaliseIdentifier(data.identifier) };

  // Reached by name: a name the host takes, and no game port of its own (the
  // router has the players' port).
  const asked = (dataInput as { route?: unknown }).route;
  let routeName: string | null = null;
  if (asked !== undefined && asked !== null) {
    routeName = parseRouteName((asked as { name?: unknown }).name);
    assertRoutableContainer({ projectKey, identifier: data.identifier });
    data = { ...data, port: ROUTER_PORT };
  }
  const named = data;

  // Every port its container will publish (none of a game port when it is
  // reached by name), each a number the database can keep.
  if (!isPortNumber(named.port) || (named.rconPort != null && !isPortNumber(named.rconPort))) {
    throw badRequest("A port must be a whole number between 1 and 65535");
  }
  const published = publishedPorts({ port: named.port, rconPort: named.rconPort, routed: !!routeName });

  // The folder a deleted server left under this name, if the host moved one aside.
  let movedAside = null as string | null;
  // The check of the ports and the names, the record and the folder as one
  // step among the creates on this host: two creates whose ports or names
  // meet cannot both pass. Another panel process does not share this lock:
  // the record's port keys are refused by the database there.
  const server = await withServerNamesLock(host, async () => {
    // No other server of the host may have the ports, and the host itself must
    // have nothing on them. The same port on another host is fine.
    if (routeName) {
      await assertHostRoutes(host);
      await assertRouteNameFree(host, routeName, undefined, projectKey);
      await assertRouteRoom(host);
      await assertRouteQuota(host, projectKey, routeName);
    }
    await assertPortsFree({ ports: published, host });
    await assertServerNamesFree({ projectKey, identifier: named.identifier, host });

    let created;
    try {
      created = await ServerModel.create({
        ...named,
        projectKey,
        // The database refuses a second server with this folder on the host.
        folderKey: folderKeyOf({ projectKey, identifier: named.identifier, host }),
        // ... and a second server with one of these ports on the host.
        portKeys: keysOn(host, published),
        ...(routeName ? { route: { name: routeName }, routeKey: routeKeyOf(host, routeName) } : {}),
        // The wizard's values go into server.properties at the first start,
        // also over a file that a restore puts there before it.
        seedProperties: true,
        status: "stopped",
        env: named.env ?? {},
        properties: named.properties ?? {},
        access: [],
      });
    } catch (err) {
      if (routeName && (err as { code?: number }).code === 11000 && /routeKey/.test(String((err as Error).message))) {
        throw new HttpError(409, "Another server of this host has that name", "ROUTE_NAME_TAKEN");
      }
      // Another server of the host has one of the ports, given to it where
      // the check above could not see it (another panel process).
      if (isPortKeyTaken(err)) throw portTakenRefusal(err, published);
      // Another server of the host has the folder, created where the check
      // above could not see it.
      if (isFolderKeyTaken(err)) {
        throw new HttpError(
          409,
          `The identifier "${named.identifier}" cannot be used in this project: ` +
            "another server of the host has a folder of that name",
          IDENTIFIER_TAKEN,
        );
      }
      // Two creates with the same identifier in one project at once.
      if ((err as { code?: number }).code === 11000) {
        throw new HttpError(
          409,
          `The identifier "${named.identifier}" is already used in this project`,
          IDENTIFIER_TAKEN,
        );
      }
      throw err;
    }

    // A folder a deleted server left under this name is moved aside, and
    // named to the one who creates the server. If that fails, the record goes
    // again: a server whose folder is someone else's world must not be left
    // behind to start in it.
    try {
      ({ movedAside } = await hostFor(created).serverDir.ensure(serverRef(created)));
    } catch (err) {
      await ServerModel.deleteOne({ _id: created._id });
      throw err;
    }
    return created;
  });

  // If an .mrpack was uploaded via the wizard, hand it to the server's host
  // so the itzg image can find it at MODRINTH_MODPACK=/data/pack.mrpack.
  // The id is what the sender says it is: the store takes nothing but the id
  // of an upload.
  if (data.packReference?.mrpackUploadId) {
    const uploadId = data.packReference.mrpackUploadId;
    const packs = panelStore().packs;
    let opened = false;
    let pack: TakenPack | null = null;
    try {
      // Streamed from the panel's store into the server's folder (on a node:
      // in checked pieces, as work the panel does itself, which may take a
      // transfer slot kept for it). Only a pack the creating user uploaded,
      // taken in the user's turn: a new upload of theirs meanwhile does not
      // let go of it.
      pack = await takeKeptPack(actorId, uploadId);
      if (!pack) throw new Error(`No uploaded .mrpack file with the id ${uploadId}`);
      opened = true;
      await hostFor(server).files.uploadStream(serverRef(server), "pack.mrpack", pack.stream, { panelWork: true });
      await packs.remove(uploadId, actorId).catch(() => {});
      pack.release();
    } catch (err) {
      pack?.release();
      if (!server.host) {
        // On this machine the server is created all the same, and the
        // panel's copy, which waited for this server only, goes.
        console.warn("[createServer] Could not copy .mrpack file:", err);
        if (opened) await packs.remove(uploadId, actorId).catch(() => {});
      } else {
        // On a node, no server that would start without its pack: the record
        // and its folder go again. A pack that is there is kept, so the user
        // can try again with it (it expires as every upload does).
        await hostFor(server)
          .serverDir.remove(serverRef(server))
          .catch((e) => console.warn("[createServer] Could not remove the folder on the node:", e));
        await ServerModel.deleteOne({ _id: server._id });
        if (!opened) {
          throw new HttpError(
            410,
            "The uploaded modpack file is gone; upload it again. The server was not created.",
            PACK_GONE,
          );
        }
        throw new HttpError(
          502,
          `The modpack file could not be passed to the server's node (${publicErrorMessage(err, "it failed")}). ` +
            "The server was not created; the file is kept, so you can try again.",
          PACK_NOT_ON_NODE,
        );
      }
    }
  }

  if (routeName) await syncAfterChange(host);

  await logAction(projectKey, "SERVER_CREATED", actorId, {
    serverId: server._id.toString(),
    name: data.name,
    identifier: data.identifier,
    ...(movedAside ? { folderMovedAside: movedAside } : {}),
  });

  // --- Auto-Permissions für den Ersteller ---
  await grantIfAbsent(actorId, `server.read:${server._id.toString()}`);
  await grantIfAbsent(actorId, `server.write:${server._id.toString()}`);

  // Populate server.access for all existing project members so that
  // assertServerPermission has consistent data regardless of when the
  // server was created relative to when members were added.
  // In the turn of the project's member changes: one that came before it is
  // in the members read here, one that comes after it finds the server (its
  // record is there by now). One made since the record was may have given
  // someone their entry already: they get no second one.
  await changingMembers(projectKey, async () => {
    const project = await ProjectModel.findOne({ key: projectKey })
      .select("members")
      .lean();
    if (project?.members.length) {
      const now = await ServerModel.findById(server._id).select("access").lean();
      const listed = new Set((now?.access ?? []).map((a) => a.userId.toString()));
      const accessEntries = project.members
        .map((m) => ({
          userId: m.userId,
          permissions: ROLE_SERVER_PERMISSIONS[m.role as ProjectMemberRole] ?? [],
        }))
        .filter((e) => e.permissions.length > 0 && !listed.has(e.userId.toString()));

      if (accessEntries.length > 0) {
        await ServerModel.findByIdAndUpdate(server._id, {
          $push: { access: { $each: accessEntries } },
        });
      }
    }
  });

  return Object.assign(server.toObject() as IServer, movedAside ? { folderMovedAside: movedAside } : {});
}

const CONFIG_FIELDS = new Set([
  "image",
  "tag",
  "port",
  "rconPort",
  "memory",
  "cpus",
  "version",
  "serverType",
  "modLoader",
  "packSource",
  "packReference",
  "resolvedMinecraftVersion",
  "resolvedLoader",
  "resolvedLoaderVersion",
  "proxyLoader",
  "javaArgs",
  "javaVersion",
  "env",
]);

/**
 * What a user may change about a server: its configuration, its name, and
 * whether it starts with the host. Everything else is the panel's: which
 * container it is, whose it is, who may use it, the limits of its blueprint.
 *
 * Not among them: `properties`. A server's properties are its
 * server.properties file, changed through server-properties.service.
 */
const EDITABLE_FIELDS = new Set([...CONFIG_FIELDS, "name", "startOnBoot"]);

/**
 * Changes a server's settings. `patch` is what a client sent (the settings
 * page, the API): only EDITABLE_FIELDS are accepted, and a request that
 * carries anything else is refused as a whole.
 */
export async function updateServer(
  serverId: string,
  patch: Partial<IServer>,
): Promise<IServer> {
  await connectDB();

  // Also catches update operators ("$set", "$unset", ...): the patch is
  // handed to the database below.
  const refused = Object.keys(patch).filter((field) => !EDITABLE_FIELDS.has(field));
  if (refused.length > 0) {
    throw badRequest(`These fields cannot be changed: ${refused.join(", ")}`);
  }

  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  // Its ports and settings go with it to the other host as they are now.
  assertNotMoving(server);

  // A modpack's loader is a plain name: it becomes the pack's loader in the container's environment.
  // The one set for the PROXY protocol is none, or a plain name too.
  for (const [field, value] of [["resolvedLoader", patch.resolvedLoader], ["proxyLoader", patch.proxyLoader]] as const) {
    if (value === undefined || (field === "proxyLoader" && value === null)) continue;
    if (typeof value !== "string" || !/^[A-Za-z]{2,24}$/.test(value)) {
      throw badRequest("A loader is a plain name such as fabric, quilt, neoforge or forge");
    }
  }

  // A new image must be an allowed one; a server keeps the one it has.
  if (patch.image !== undefined && patch.image !== server.image) assertAllowedImage(patch.image);
  if (patch.env !== undefined) {
    assertServerEnv(patch.env);
    // The env a hardened host could not start the server with is not saved.
    await assertNoAutopauseWhenHardened({ ...server.toObject(), ...patch } as Partial<IServer>);
  }

  if (patch.memory != null && server.maxRamMb != null && patch.memory > server.maxRamMb) {
    throw new Error(
      `RAM exceeds blueprint limit: ${patch.memory} MB requested, ${server.maxRamMb} MB allowed`,
    );
  }

  if (patch.cpus != null && server.maxCpus != null && patch.cpus > server.maxCpus) {
    throw new Error(
      `CPU exceeds blueprint limit: ${patch.cpus} cores requested, ${server.maxCpus} cores allowed`,
    );
  }

  // A port the server is to publish must be free on its host. The ports it
  // publishes already are its own, also when they only change places; the
  // game port of a server reached by name is published by none.
  const touchesPorts = patch.port !== undefined || patch.rconPort !== undefined;
  if (patch.port !== undefined && !isPortNumber(patch.port)) {
    throw badRequest("A port must be a whole number between 1 and 65535");
  }
  if (patch.rconPort != null && !isPortNumber(patch.rconPort)) {
    throw badRequest("A port must be a whole number between 1 and 65535");
  }
  // One port is never published twice (as for a name's game port, server-routing).
  const gameAfter = patch.port ?? server.port;
  const rconAfter = patch.rconPort !== undefined ? patch.rconPort : server.rconPort;
  if (touchesPorts && rconAfter != null && rconAfter === gameAfter) {
    throw badRequest("The game port and the RCON port must differ");
  }
  const routed = !!server.route?.name;
  const before = publishedPorts({ port: server.port, rconPort: server.rconPort, routed });
  const after = publishedPorts({
    port: patch.port ?? server.port,
    rconPort: patch.rconPort !== undefined ? patch.rconPort : server.rconPort,
    routed,
  });
  const hostId = hostIdOf(server.host);
  const had = new Set(before.map((port) => portKey(hostId, port)));
  const newPorts = after.filter((port) => !had.has(portKey(hostId, port)));
  // While it starts, its container is made with the ports it has: one it gave
  // up now would go to another server, and it would come up on it all the same.
  const changesPorts = newPorts.length > 0 || after.length !== before.length;
  if (changesPorts && server.status === "starting") throw serverStarting();
  // The record's reservations, changed in the same write as its ports, and
  // only on the record as it was read: a change of its ports, its route or
  // its host meanwhile is refused rather than given the wrong keys.
  const reserve = touchesPorts ? { portKeys: await keysForChange(server, after) } : {};
  const asRead = {
    ...(touchesPorts ? { ...keyedAs(server), move: null } : {}),
    ...(changesPorts ? { status: { $ne: "starting" as const } } : {}),
  };

  // A container runs with the configuration it was created from, whatever is
  // stored afterwards. A change to it is counted, so that a running server
  // can be told apart from its settings (see getServerStatus); the next start
  // or restart builds a new container from them (see startExistingContainer).
  const stored = server.toObject({ flattenMaps: true }) as unknown as Record<string, unknown>;
  const changesConfig = Object.entries(patch).some(
    ([field, value]) =>
      CONFIG_FIELDS.has(field) &&
      value !== undefined &&
      !isDeepStrictEqual(stored[field], value),
  );

  const write = async (guard: Record<string, unknown> = {}) => {
    try {
      return await ServerModel.findOneAndUpdate(
        { _id: serverId, ...asRead, ...guard },
        { $set: { ...patch, ...reserve }, ...(changesConfig ? { $inc: { configRevision: 1 } } : {}) },
        { returnDocument: "after" },
      ).lean<IServer>();
    } catch (err) {
      // Another server holds one of the ports: given to it where the check
      // could not see it (another panel process).
      if (isPortKeyTaken(err)) throw portTakenRefusal(err, newPorts);
      throw err;
    }
  };

  /** Why a write found no record as it was read: gone, moving, or changed meanwhile. */
  const notWritten = async (): Promise<never> => {
    const now = await ServerModel.findById(serverId).select("host move status").lean<IServer>();
    if (!now) throw new Error("Server not found");
    if (now.move || hostIdOf(now.host) !== hostId) throw new HttpError(409, SERVER_MOVING_MESSAGE, SERVER_MOVING);
    if (changesPorts && now.status === "starting") throw serverStarting();
    throw serverChanged();
  };

  // A new port: its check and the write as one step among the creates and
  // changes on this host (the lock of createServer), so two that ask for the
  // same port cannot both pass. Checked and written for the host the server
  // is on under that lock: one a move took elsewhere meanwhile is refused.
  // Another panel process does not share the lock: the port keys written
  // with the port are refused by the database there.
  const updated =
    newPorts.length > 0
      ? await withServerNamesLock(server.host, async () => {
          const now = await ServerModel.findById(serverId).select("host move").lean<IServer>();
          if (!now) throw new Error("Server not found");
          assertNotMoving(now);
          assertStillOn(now, server.host);
          await assertPortsFree({
            ports: newPorts,
            host: server.host,
            exceptServerId: serverId,
            ignoreContainerId: server.containerId ?? undefined,
          });
          return (await write({ move: null, ...onHost(server.host) })) ?? (await notWritten());
        })
      : await write();
  if (!updated) return touchesPorts ? notWritten() : Promise.reject(new Error("Server not found"));

  return updated;
}

export async function deleteServer(
  serverId: string,
  actorId: string,
): Promise<void> {
  await connectDB();

  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  // Its record is what the move switches, and its copies are on two hosts.
  assertNotMoving(server);
  // What a move left on a host waits for its confirmation first.
  await assertNoMoveLeft(serverId);

  // Whatever the status says: a server that was stopped but not removed still
  // has a container, and it would be left behind holding the server's name.
  // On a node that was revoked it is out of reach for good: the record goes,
  // the container stays on that machine, and the log says so.
  let containerLeft: string | null = null;
  if (server.containerId && !isLocalHost(server) && (await isRemovedNode(String(server.host)))) {
    containerLeft = server.containerId;
    console.warn(
      `[server] Deleting server ${serverId}: its node ${server.host} was removed; ` +
        `its container ${containerLeft} stays on that machine`,
    );
  } else if (server.containerId) {
    const host = hostFor(server);
    // A host that cannot be asked stops the delete here: the container would
    // stay behind unseen, holding the server's name and port.
    await host.system.health();
    try {
      await host.containers.remove(server.containerId, { mode: "force" });
    } catch {
      // container may already be gone
    }
  }

  await logAction(server.projectKey, "SERVER_DELETED", actorId, {
    serverId: server._id.toString(),
    name: server.name,
    identifier: server.identifier,
    ...(containerLeft ? { containerLeft, reason: "The node was removed" } : {}),
  });

  // Its name stays the project's for the hold time: held before the record
  // goes, so it is never free for another project in between. Under the
  // host's names lock, as a rename, and as the record has it now: a rename
  // while the container was removed must not leave the new name unheld
  // (#94 S-M1).
  const gaveUp = await withServerNamesLock(server.host, async () => {
    const last = await ServerModel.findById(serverId).select("host route").lean<Pick<IServer, "host" | "route">>();
    const name = last?.route?.name ?? null;
    if (name) await holdRouteName(last!.host, name, server.projectKey);
    await ServerModel.findByIdAndDelete(serverId);
    return name;
  });
  // Its route goes from the host's router.
  if (gaveUp || server.route?.name) await syncAfterChange(server.host);

  // Release any blueprint that was linked to this server
  await BlueprintModel.updateOne(
    { serverId: server._id, status: "claimed" },
    { $set: { status: "available" }, $unset: { serverId: "" } },
  );
}

// ---------------------------------------------------------------------------
// LIFECYCLE
//
// Every start and stop follows the same steps:
//   1. hold a lifecycle operation for the server (see lifecycle-ops)
//   2. claim the transitional status ("starting" / "stopping") atomically
//   3. do the Docker work
//   4. store the outcome and release the operation
//
// While the operation is held the status belongs to it: the status sync and
// the Docker event listener leave the server alone.
// ---------------------------------------------------------------------------

function errorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/**
 * Whether an order to the server's node failed because the node could not be
 * asked (gone before it answered, or not there): what it did is not known.
 * The server keeps its "starting" or "stopping", and the compare when the
 * node connects again settles it by what the node has.
 */
function nodeWentAway(server: { host?: string | null }, err: unknown): boolean {
  return !isLocalHost(server) && errorCode(err) === "HOST_UNREACHABLE";
}

/**
 * A stop that failed: an error, unless the node went away meanwhile (see
 * nodeWentAway). In error, the server is off its node's start list at once,
 * without waiting for the node (leave-list): the caller throws the stop's
 * own error next, and still holds the server.
 */
async function storeStopFailure(serverId: string, server: IServer, err: unknown): Promise<void> {
  if (nodeWentAway(server, err)) {
    console.warn(`[server] The node of ${serverId} went away during a stop; it stays stopping until the node is back`);
    return;
  }
  const failed = await ServerModel.updateOne(
    { _id: serverId, status: "stopping" },
    { $set: { status: "error", containerStatus: errorText(err, "stop failed") } },
  );
  if (failed.modifiedCount) leaveNodeListSoon(server);
}

function notifyDiscord(
  server: IServer,
  event: "SERVER_STARTED" | "SERVER_STOPPED",
  details: string,
): void {
  // Never rejects: the Discord module being away must not affect a start/stop.
  void sendServerEventToDiscordModule(server._id.toString(), event, server.name, details);
}

/** What the record of a server says of a start that failed: a port it could not have is said as the page says it, not in Docker's words. */
function startFailure(err: unknown): string {
  const text = errorText(err, "deploy failed");
  if (errorCode(err) === RCON_PORT_NONE_FREE) return RCON_PORT_NONE_FREE_STATUS;
  return errorCode(err) === PORT_RESERVED || saysPortInUse(text) ? PORT_IN_USE_STATUS : text;
}

/** Runs the Docker part of an operation without making the caller wait. */
function runInBackground(
  label: string,
  serverId: string,
  release: () => void,
  work: () => Promise<unknown>,
): void {
  void work()
    .catch((err) =>
      console.error(`[server] Background ${label} failed for ${serverId}:`, err),
    )
    .finally(release);
}

/**
 * Refuses (503) before anything is claimed when the server's host cannot be
 * asked: a node that is offline. Its stored status stays as it is.
 */
async function assertReachable(serverId: string): Promise<void> {
  const where = await ServerModel.findById(serverId).select("host").lean();
  if (where) assertHostReachable(where);
}

/**
 * What a claim asks of the server's move mark: none (the user's actions), or
 * the move's own (the move stops and starts the server it moves).
 */
function moveFilter(moveId?: string): Record<string, unknown> {
  return moveId ? { "move.id": moveId } : { move: null };
}

async function claimStart(serverId: string, moveId?: string): Promise<IServer> {
  const server = await ServerModel.findOneAndUpdate(
    // Never while a backup is restored into it (see server-restore), nor
    // while it moves to another host (server-move-gate).
    { _id: serverId, status: { $in: ["stopped", "error"] }, restoringSince: null, ...moveFilter(moveId) },
    // A start the user asked for begins with a clean slate: the reason for the
    // previous failure and the crash record no longer apply.
    { $set: { status: "starting" }, $unset: { containerStatus: 1, crash: 1 } },
    { returnDocument: "before" },
  );
  if (!server) {
    const current = await ServerModel.findById(serverId).select("status restoringSince move").lean();
    if (!current) throw new Error("Server not found");
    if (!moveId) assertNotMoving(current);
    assertNotRestoring(current);
    throw new Error(`Server cannot be started from state: ${current.status}`);
  }
  return server;
}

async function claimStop(
  serverId: string,
  from: IServer["status"][],
  action = "stopped",
  moveId?: string,
): Promise<IServer> {
  const server = await ServerModel.findOneAndUpdate(
    {
      _id: serverId,
      status: { $in: from },
      containerId: { $exists: true, $ne: null },
      ...moveFilter(moveId),
    },
    { $set: { status: "stopping" } },
    { returnDocument: "before" },
  );
  if (!server) {
    const current = await ServerModel.findById(serverId)
      .select("status containerId move")
      .lean();
    if (!current) throw new Error("Server not found");
    if (!moveId) assertNotMoving(current);
    if (!current.containerId && from.includes(current.status)) {
      throw new Error("Server has no container");
    }
    throw new Error(`Server cannot be ${action} from state: ${current.status}`);
  }
  return server;
}

/** Creates and starts a new container from the server's current settings. */
async function deployContainer(server: IServer) {
  // Whatever way the start came: autopause and hardening are never made together (lib/servers/hardening).
  await assertNoAutopauseWhenHardened(server);
  // Nor a start that cannot tell which PROXY switch, of several on, the game reads (#93).
  assertProxyKindKnown(server);
  // The host names the container and mounts the server's folder itself.
  const spec = toContainerSpec(deployConfigFromDoc(server, fingerprintDataDir(server)));

  const result = await hostFor(server).containers.deploy(serverRef(server), spec);
  // The PROXY kind the host turned off before making it: no longer on once this succeeded.
  return { ...result, turnedOff: spec.proxyOff };
}

/**
 * Starts the container the server already has. Returns false when there is
 * nothing to reuse: the container is gone, or it is not the one the panel
 * would make now (kept-container): it was created from settings that have
 * changed since, or it holds an env key the panel now drops. A container
 * keeps the memory, version, mods and env it was created with, so restarting
 * it would silently ignore those changes; it is removed and the caller
 * deploys a new one.
 */
async function startExistingContainer(
  server: IServer,
  containerId: string,
): Promise<boolean> {
  if (!(await keepIfCurrent(server, containerId))) return false;

  try {
    await hostFor(server).containers.start(containerId);
  } catch (err) {
    if (isContainerNotFound(err)) return false;
    if (errorCode(err) !== "CONTAINER_ALREADY_RUNNING") throw err;
  }
  return true;
}

/** Stops and removes a container. One that no longer exists counts as removed. */
async function destroyContainer(server: IServer, containerId: string): Promise<void> {
  try {
    await hostFor(server).containers.remove(containerId, {
      mode: "graceful",
      stopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    });
  } catch (err) {
    if (!isContainerNotFound(err)) throw err;
  }
}

/**
 * What every start of a server reached by name does before its container is
 * made (a start and a version update's start): a host whose runner is too old
 * to route refuses it, the PROXY kind is settled (the container is made from
 * it), and the kind the host is about to set up is written down first. A start
 * that then fails or is cancelled has set it up all the same, and a later
 * deploy without it turns it off (proxyOff). The kind set up before stays
 * known as one that may still be on (`proxyStillOn`) until a deploy turned it
 * off: this one, unless it fails first. Returns the record as it is now.
 */
async function readyRoutedStart(server: IServer): Promise<IServer> {
  if (!server.route) return server;
  if ((await hostRouting(server.host ?? LOCAL_HOST_ID)) === "needs-update") {
    throw routingNeedsUpdate();
  }
  const ready = await prepareRoute(server);
  const kind = ready.route?.proxy;
  if (kind && kind !== "none" && ready.proxySetUp !== kind) {
    const before = ready.proxySetUp;
    await ServerModel.updateOne(
      { _id: ready._id },
      { $set: { proxySetUp: kind }, ...(before ? { $addToSet: { proxyStillOn: before } } : {}) },
    );
    ready.proxySetUp = kind;
    if (before && !ready.proxyStillOn?.includes(before)) ready.proxyStillOn = [...(ready.proxyStillOn ?? []), before];
  }
  return ready;
}

/**
 * Sees to it that the ports the server's container is about to be made with
 * are its own (reserveForStart); looked at before the claim already
 * (assertStartAllowed), but for a move's own start. From the claim on they do
 * not change any more: a change of them is refused while the server starts
 * (updateServer, setServerRouting). Returns the record the container is made
 * from: read again when the server got another RCON port.
 */
async function withItsPorts(server: IServer): Promise<IServer> {
  if (!(await reserveForStart(server._id, server))) return server;
  const now = await ServerModel.findById(server._id);
  if (!now) throw new Error("Server not found");
  return now;
}

/**
 * Brings the server's container up and stores the result.
 * Expects the status to be "starting", claimed by the caller.
 */
async function _executeStartServer(
  serverId: string,
  server: IServer,
  actorId: string,
): Promise<{ containerId: string }> {
  let containerId = server.containerId;
  let containerStatus = "running";
  let turnedOff: ProxyKind | undefined;

  // The server is down, so its server.properties is the panel's to write:
  // changes that were saved while it ran go in now.
  await applyPropertiesBeforeStart(server);

  try {
    server = await withItsPorts(server);
    server = await readyRoutedStart(server);
    if (!containerId || !(await startExistingContainer(server, containerId))) {
      const result = await deployContainer(server);
      containerId = result.containerId;
      containerStatus = result.status;
      turnedOff = result.turnedOff;
    }
  } catch (err) {
    if (nodeWentAway(server, err)) {
      console.warn(`[server] The node of ${serverId} went away during a start; it stays starting until the node is back`);
      throw err;
    }
    // Docker could not publish the port: something took it since the server was given it.
    const portInUse = saysPortInUse(errorText(err, ""));
    const failed = await ServerModel.updateOne(
      { _id: serverId, status: "starting" },
      {
        $set: {
          status: "error",
          containerStatus: startFailure(err),
        },
      },
    );
    // A kept container whose start failed is kept, with its id: off its
    // node's start list, so a boot does not start it (#121).
    if (failed.modifiedCount) leaveNodeListSoon(server);
    if (portInUse) {
      throw new HttpError(409, `Port ${server.port} is already in use on the host`, PORT_IN_USE);
    }
    throw err;
  }

  const proxy = proxyKindsAfterDeploy(server, turnedOff);
  const stored = await ServerModel.findOneAndUpdate(
    { _id: serverId, status: "starting" },
    {
      $set: {
        status: "running",
        containerId,
        containerStatus,
        // The settings this start was given, not the ones stored by now:
        // a change saved in the meantime still waits for a restart.
        runningRevision: server.configRevision ?? 0,
        ...proxy.$set,
      },
      ...(Object.keys(proxy.$unset).length ? { $unset: proxy.$unset } : {}),
    },
  );
  if (!stored) {
    // A stop was requested while the container was coming up. The stop wins:
    // take the container down again instead of leaving it running unseen.
    await destroyContainer(server, containerId).catch((err) =>
      console.warn(`[server] Could not remove container of cancelled start ${serverId}:`, err),
    );
    throw new Error("Start was cancelled by a stop request");
  }

  await logAction(server.projectKey, "SERVER_STARTED", actorId, {
    serverId: server._id.toString(),
    containerId,
  });
  notifyDiscord(server, "SERVER_STARTED", "Server is now online.");
  return { containerId };
}

/**
 * Hard stop: stops and removes the container.
 * Expects the status to be "stopping", claimed by the caller.
 */
async function _executeStopServer(
  serverId: string,
  server: IServer,
  actorId: string,
): Promise<void> {
  try {
    if (server.containerId) await destroyContainer(server, server.containerId);
  } catch (err) {
    await storeStopFailure(serverId, server, err);
    throw err;
  }

  await ServerModel.updateOne(
    { _id: serverId, status: "stopping" },
    { $set: { status: "stopped" }, $unset: { containerId: 1, containerStatus: 1 } },
  );
  await logAction(server.projectKey, "SERVER_STOPPED", actorId, {
    serverId: server._id.toString(),
  });
  notifyDiscord(server, "SERVER_STOPPED", "Server has been stopped.");
}

/** Stops a container and keeps it. Returns false if it no longer exists. */
async function stopAndKeepContainer(server: IServer, containerId: string): Promise<boolean> {
  try {
    await hostFor(server).containers.stop(containerId, STOP_TIMEOUT_SECONDS);
  } catch (err) {
    if (isContainerNotFound(err)) return false;
    if (errorCode(err) !== "CONTAINER_ALREADY_STOPPED") throw err;
  }
  return true;
}

/**
 * Soft stop: stops the container but keeps it, so the next start is quick.
 * Only one the panel would make now is kept (kept-container): a node's runner
 * starts a kept container on its own when the node boots, as it is. Any other
 * is removed, and the next start makes it anew.
 * Expects the status to be "stopping", claimed by the caller.
 */
async function _executeSoftStopServer(
  serverId: string,
  server: IServer,
  actorId: string,
): Promise<void> {
  let containerGone = false;

  try {
    containerGone =
      !(await stopAndKeepContainer(server, server.containerId!)) ||
      !(await keepIfCurrent(server, server.containerId!));
  } catch (err) {
    await storeStopFailure(serverId, server, err);
    throw err;
  }

  await ServerModel.updateOne(
    { _id: serverId, status: "stopping" },
    containerGone
      ? { $set: { status: "stopped" }, $unset: { containerId: 1, containerStatus: 1 } }
      : { $set: { status: "stopped", containerStatus: "exited" } },
  );
  await logAction(server.projectKey, "SERVER_STOPPED", actorId, {
    serverId: server._id.toString(),
  });
  notifyDiscord(server, "SERVER_STOPPED", "Server has been stopped.");
}

/**
 * Restart. Goes from "stopping" straight to "starting", so the server never
 * looks stopped in between. Expects the status to be "stopping", claimed by
 * the caller.
 *
 *   normal  stops the container and starts the same one again
 *   hard    removes the container and builds a new one — after switching to
 *           the Minecraft version `updateTo`, if one is given
 */
async function _executeRestartServer(
  serverId: string,
  server: IServer,
  actorId: string,
  mode: { hard: boolean; updateTo?: string | null },
): Promise<void> {
  let containerGone = true;

  try {
    if (!server.containerId) {
      // nothing to stop
    } else if (mode.hard) {
      await destroyContainer(server, server.containerId);
    } else {
      containerGone = !(await stopAndKeepContainer(server, server.containerId));
    }
  } catch (err) {
    await storeStopFailure(serverId, server, err);
    throw err;
  }

  await logAction(server.projectKey, "SERVER_STOPPED", actorId, {
    serverId: server._id.toString(),
  });

  // A backup may have started while the server was shutting down. It needs
  // the server to stay down, so the restart ends here.
  const activeBackup = await BackupModel.findOne({
    serverId,
    status: { $in: ["pending", "in_progress"] },
  }).lean();
  if (activeBackup) {
    console.warn(
      `[server] Restart of ${serverId} ended after the stop: a backup started in the meantime.`,
    );
    // Stopped now, it keeps its container only as a soft stop would.
    if (!containerGone) {
      try {
        containerGone = !(await keepIfCurrent(server, server.containerId!));
      } catch (err) {
        await storeStopFailure(serverId, server, err);
        throw err;
      }
    }
    await ServerModel.updateOne(
      { _id: serverId, status: "stopping" },
      containerGone
        ? { $set: { status: "stopped" }, $unset: { containerId: 1, containerStatus: 1 } }
        : { $set: { status: "stopped", containerStatus: "exited" } },
    );
    notifyDiscord(server, "SERVER_STOPPED", "Server has been stopped.");
    return;
  }

  const fresh = await ServerModel.findOneAndUpdate(
    { _id: serverId, status: "stopping" },
    {
      $set: { status: "starting" },
      $unset: containerGone
        ? { containerId: 1, containerStatus: 1, crash: 1 }
        : { containerStatus: 1, crash: 1 },
    },
    { returnDocument: "after" },
  );
  if (!fresh) return;

  if (mode.updateTo) {
    await _executeVersionUpdateAndStart(serverId, fresh, actorId, mode.updateTo);
  } else {
    // A kept container is started again, unless the settings changed since
    // it was created: then it is replaced (see startExistingContainer).
    await _executeStartServer(serverId, fresh, actorId);
  }
}

// ---------------------------------------------------------------------------
// LIFECYCLE — public synchronous versions (block until Docker op completes)
// ---------------------------------------------------------------------------

export async function startServer(
  serverId: string,
  actorId: string,
): Promise<{ containerId: string }> {
  await connectDB();
  await assertStartAllowed(serverId);
  await assertReachable(serverId);

  const release = holdLifecycleOp(serverId);
  try {
    const server = await claimStart(serverId);
    return await _executeStartServer(serverId, server, actorId);
  } finally {
    release();
  }
}

/**
 * Soft-stop: stop the container but keep it (can be restarted quickly).
 */
export async function softStopServer(
  serverId: string,
  actorId: string,
): Promise<void> {
  await connectDB();
  await assertReachable(serverId);

  const release = holdLifecycleOp(serverId);
  try {
    const server = await claimStop(serverId, ["running", "starting", "error"]);
    await _executeSoftStopServer(serverId, server, actorId);
  } finally {
    release();
  }
}

/**
 * Hard-stop: stop and remove the container entirely.
 */
export async function stopServer(
  serverId: string,
  actorId: string,
): Promise<void> {
  await connectDB();
  await assertReachable(serverId);

  const release = holdLifecycleOp(serverId);
  try {
    // Also from "stopped": a soft-stopped server still has a container to remove.
    const server = await claimStop(serverId, ["running", "starting", "error", "stopped"]);
    await _executeStopServer(serverId, server, actorId);
  } finally {
    release();
  }
}

export async function recreateServer(
  serverId: string,
  actorId: string,
): Promise<void> {
  await connectDB();
  // Refused before it is stopped: stopped for a start that is refused, it would stay down.
  await assertStartAllowed(serverId);
  await assertReachable(serverId);

  const existing = await ServerModel.findById(serverId).select("containerId").lean();
  if (!existing) throw new Error("Server not found");

  if (existing.containerId) {
    await stopServer(serverId, actorId);
  }
  await startServer(serverId, actorId);
}

// ---------------------------------------------------------------------------
// LIFECYCLE — async "begin" variants (return immediately, Docker runs in background)
// Use these from API routes to avoid blocking the HTTP response on Docker ops.
// ---------------------------------------------------------------------------

/**
 * Backs the server up, switches it to the new version and starts it.
 * Expects the status to be "starting", claimed by the caller.
 */
async function _executeVersionUpdateAndStart(
  serverId: string,
  claimed: IServer,
  actorId: string,
  latest: string,
): Promise<void> {
  const from = claimed.resolvedMinecraftVersion ?? null;

  // As a start's failure: off the node's start list too.
  const fail = async (reason: string) => {
    const failed = await ServerModel.updateOne(
      { _id: serverId, status: "starting" },
      { $set: { status: "error", containerStatus: reason } },
    );
    if (failed.modifiedCount) leaveNodeListSoon(claimed);
  };

  let result: Awaited<ReturnType<typeof deployContainer>>;
  let fresh: IServer | null;

  try {
    // 1) Pre-update backup — orchestration owns the lifecycle, so bypass the
    //    "stopped/running only" guard while status is "starting".
    const backup = await createBackupWithStrategy(
      serverId,
      ["world", "config", "mods", "plugins", "datapacks"],
      actorId,
      { bypassStateGuard: true, reason: "pre-update" },
    );

    // 2) Wait for the backup to reach a terminal state.
    const final = await waitForBackupTerminal(backup._id.toString());

    if (final.status !== "completed") {
      await fail("pre-update backup failed");
      // Why it failed, as the backup's record says: the backup runner leaves
      // the log of a failed pre-update backup to this one.
      const failed = await BackupModel.findById(backup._id).select("errorMessage").lean();
      await logAction(claimed.projectKey, "BACKUP_FAILED", actorId, {
        serverId,
        backupId: backup._id.toString(),
        reason: "pre-update backup failed",
        ...(failed?.errorMessage ? { error: failureForLog(failed.errorMessage) } : {}),
      });
      return;
    }

    // A backup the worker made is logged as created by the backup runner when
    // its job is done, with this reason. The module's report logs it only as
    // completed: it is logged as created here.
    if (backup.strategy === "async") {
      await logAction(claimed.projectKey, "BACKUP_CREATED", actorId, {
        serverId,
        backupId: backup._id.toString(),
        reason: "pre-update",
      });
    }

    // 3) Switch version + java, then reload the fresh doc.
    await ServerModel.findByIdAndUpdate(serverId, {
      resolvedMinecraftVersion: latest,
      javaVersion: HIGHEST_JAVA_VERSION,
    });
    fresh = await ServerModel.findById(serverId);
    if (!fresh) throw new Error("Server not found");

    // 4) Deploy. A container kept from before the update is replaced; one
    //    reached by name is made ready as on every start (its PROXY mod
    //    follows the new version).
    await applyPropertiesBeforeStart(fresh);
    fresh = await withItsPorts(fresh);
    fresh = await readyRoutedStart(fresh);
    result = await deployContainer(fresh);
  } catch (err) {
    await fail(startFailure(err));
    throw err;
  }

  const proxy = proxyKindsAfterDeploy(fresh, result.turnedOff);
  const stored = await ServerModel.findOneAndUpdate(
    { _id: serverId, status: "starting" },
    {
      $set: {
        status: "running",
        containerId: result.containerId,
        containerStatus: result.status,
        runningRevision: fresh.configRevision ?? 0,
        ...proxy.$set,
      },
      ...(Object.keys(proxy.$unset).length ? { $unset: proxy.$unset } : {}),
    },
  );
  if (!stored) {
    await destroyContainer(fresh, result.containerId).catch(() => {});
    throw new Error("Start was cancelled by a stop request");
  }

  await logAction(fresh.projectKey, "SERVER_VERSION_UPDATED", actorId, {
    serverId,
    from,
    to: latest,
  });
  await logAction(fresh.projectKey, "SERVER_STARTED", actorId, {
    serverId,
    containerId: result.containerId,
  });
  notifyDiscord(fresh, "SERVER_STARTED", `Server is now online (updated to ${latest}).`);
}

/**
 * Polls a backup document until it reaches "completed" or "failed".
 * Used by the auto-update orchestration which must wait before switching.
 */
async function waitForBackupTerminal(
  backupId: string,
  timeoutMs = 30 * 60 * 1000,
  intervalMs = 1000,
): Promise<{ status: "completed" | "failed" }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const b = await BackupModel.findById(backupId).lean();
    if (!b) return { status: "failed" };
    if (b.status === "completed" || b.status === "failed") {
      return { status: b.status };
    }
    if (Date.now() > deadline) return { status: "failed" };
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** What to do when a newer Minecraft release exists for a server tracking "latest". */
export interface VersionChoice {
  versionAction?: "update" | "keep";
}

/**
 * Version pre-flight for a server that tracks the latest Minecraft release.
 * Returns the version to update to, or null to go on with the version the
 * server has. Throws VersionUpdateAvailableError when there is a newer
 * release and the caller has not said what to do about it.
 */
async function resolveVersionUpdate(
  serverId: string,
  opts?: VersionChoice,
): Promise<string | null> {
  const server = await ServerModel.findById(serverId);
  if (!server || !versionTracksLatest(server)) return null;

  let latest: string | null = null;
  try {
    latest = await getLatestRelease();
  } catch (err) {
    // Fail-open: a version-check failure must never block a start.
    console.warn(
      `[server] Version pre-flight skipped for ${serverId} (Mojang fetch failed):`,
      err,
    );
  }
  if (!latest) return null;

  const current = server.resolvedMinecraftVersion;
  if (current == null) {
    // First start: silently adopt the latest release.
    await ServerModel.findByIdAndUpdate(serverId, {
      resolvedMinecraftVersion: latest,
      javaVersion: HIGHEST_JAVA_VERSION,
    });
    return null;
  }
  if (!isUpdateAvailable(current, latest)) return null;

  if (!opts?.versionAction) throw new VersionUpdateAvailableError(current, latest);
  return opts.versionAction === "update" ? latest : null;
}

/**
 * Atomically claims "starting" state and fires the Docker start in the background.
 * Returns once the status is set; callers should poll /status for the final state.
 * Throws if the server is not in a startable state.
 */
export async function beginStartServer(
  serverId: string,
  actorId: string,
  opts?: VersionChoice,
): Promise<void> {
  await connectDB();
  await assertStartAllowed(serverId);
  await assertReachable(serverId);

  await assertNoActiveBackupForServer(serverId);

  // Runs BEFORE the status claim: asking the user changes nothing yet.
  const updateTo = await resolveVersionUpdate(serverId, opts);

  const release = holdLifecycleOp(serverId);
  let server: IServer;
  try {
    server = await claimStart(serverId);
  } catch (err) {
    release();
    throw err;
  }

  if (updateTo) {
    runInBackground("version-update start", serverId, release, () =>
      _executeVersionUpdateAndStart(serverId, server, actorId, updateTo),
    );
  } else {
    runInBackground("start", serverId, release, () =>
      _executeStartServer(serverId, server, actorId),
    );
  }
}

/**
 * Returns if no active backup exists for the given server.
 * Throws a descriptive error otherwise.
 */
async function assertNoActiveBackupForServer(serverId: string): Promise<void> {
  assertNotRestoring(await ServerModel.findById(serverId).select("restoringSince").lean());

  const active = await BackupModel.findOne({
    serverId,
    status: { $in: ["pending", "in_progress"] },
  }).lean();
  if (active) {
    throw new Error(
      "Cannot start the server while a backup is in progress. " +
        "Wait for the backup to complete before starting.",
    );
  }
}

/**
 * Atomically claims "stopping" state (hard-stop) and fires Docker destroy in background.
 */
export async function beginStopServer(
  serverId: string,
  actorId: string,
): Promise<void> {
  await connectDB();
  await assertReachable(serverId);

  const release = holdLifecycleOp(serverId);
  let server: IServer;
  try {
    server = await claimStop(serverId, ["running", "starting", "error"]);
  } catch (err) {
    release();
    throw err;
  }

  runInBackground("stop", serverId, release, () =>
    _executeStopServer(serverId, server, actorId),
  );
}

// ---------------------------------------------------------------------------
// For a move (server-move.service)
//
// The server carries the move's mark, which refuses the user's own starts and
// stops; the move claims with its own id instead and waits for the outcome.
// ---------------------------------------------------------------------------

/**
 * Stops the server the normal way (it saves, and its container is removed)
 * and waits until it is down. A container kept by a soft stop is removed too.
 * Says whether the server ran.
 */
export async function stopForMove(
  serverId: string,
  moveId: string,
  actorId: string,
): Promise<{ wasRunning: boolean }> {
  await connectDB();
  const current = await ServerModel.findOne({ _id: serverId, "move.id": moveId }).lean<IServer>();
  if (!current) throw new Error("The server is not being moved by this move");

  if (current.status === "stopped") {
    if (current.containerId) {
      await destroyContainer(current, current.containerId);
      await ServerModel.updateOne(
        { _id: serverId, status: "stopped", containerId: current.containerId },
        { $unset: { containerId: 1, containerStatus: 1 } },
      );
    }
    return { wasRunning: false };
  }

  const release = holdLifecycleOp(serverId);
  try {
    if (!current.containerId) {
      // An error without a container: nothing runs.
      await ServerModel.updateOne({ _id: serverId, status: "error", containerId: null }, { $set: { status: "stopped" } });
      return { wasRunning: false };
    }
    const server = await claimStop(serverId, ["running", "starting", "error"], "stopped", moveId);
    await _executeStopServer(serverId, server, actorId);
    return { wasRunning: server.status === "running" || server.status === "starting" };
  } finally {
    release();
  }
}

/** Starts the server where its record says it is now, and waits for the container to be up. */
export async function startForMove(
  serverId: string,
  moveId: string,
  actorId: string,
): Promise<{ containerId: string }> {
  await connectDB();
  const release = holdLifecycleOp(serverId);
  try {
    const server = await claimStart(serverId, moveId);
    return await _executeStartServer(serverId, server, actorId);
  } finally {
    release();
  }
}

/**
 * Atomically claims "stopping" state (soft-stop, keeps container) and fires Docker stop in background.
 */
export async function beginSoftStopServer(
  serverId: string,
  actorId: string,
): Promise<void> {
  await connectDB();
  await assertReachable(serverId);

  const release = holdLifecycleOp(serverId);
  let server: IServer;
  try {
    server = await claimStop(serverId, ["running"]);
  } catch (err) {
    release();
    throw err;
  }

  runInBackground("soft-stop", serverId, release, () =>
    _executeSoftStopServer(serverId, server, actorId),
  );
}

/**
 * Normal restart: atomically claims "stopping", then stops the server and
 * starts the same container again in the background.
 */
export async function beginRestartServer(
  serverId: string,
  actorId: string,
): Promise<void> {
  await connectDB();
  // Refused while it runs: stopped for a start that is refused, it would stay down.
  await assertStartAllowed(serverId);
  await assertReachable(serverId);

  // A restart starts the server again, which a running backup must not see.
  await assertNoActiveBackupForServer(serverId);

  const release = holdLifecycleOp(serverId);
  let server: IServer;
  try {
    server = await claimStop(serverId, ["running"], "restarted");
  } catch (err) {
    release();
    throw err;
  }

  runInBackground("restart", serverId, release, () =>
    _executeRestartServer(serverId, server, actorId, { hard: false }),
  );
}

/**
 * Hard restart: atomically claims "stopping", then removes the container and
 * builds a new one in the background. This is how a server is rebuilt for an
 * update, so a newer Minecraft release is offered first, as on a start.
 */
export async function beginRecreateServer(
  serverId: string,
  actorId: string,
  opts?: VersionChoice,
): Promise<void> {
  await connectDB();
  await assertStartAllowed(serverId);
  await assertReachable(serverId);

  await assertNoActiveBackupForServer(serverId);

  // Runs BEFORE the status claim: the server keeps running while the user
  // is asked whether to update.
  const updateTo = await resolveVersionUpdate(serverId, opts);

  const release = holdLifecycleOp(serverId);
  let server: IServer;
  try {
    server = await claimStop(serverId, ["running"], "restarted");
  } catch (err) {
    release();
    throw err;
  }

  runInBackground("hard restart", serverId, release, () =>
    _executeRestartServer(serverId, server, actorId, { hard: true, updateTo }),
  );
}

export interface ServerStatusInfo {
  status: IServer["status"];
  /** Of a routed server: the kind of PROXY the last start set up, and why there was none. */
  routeProxy?: { proxy?: string; why?: string };
  /** Docker's state word, or the reason the server is in "error" */
  containerStatus?: string;
  /** Milliseconds the container has been up */
  uptime?: number;
  /**
   * Present while crashes still matter: the server was stopped for crashing,
   * or crashed recently enough that another crash continues the row.
   */
  crash?: {
    count: number;
    lastAt: string;
    lastExitCode: number;
    halted: boolean;
    /** Crashes in a row at which the server is stopped */
    limit: number;
  };
  /**
   * The server runs with older settings than the ones stored: they were
   * changed since it was started and apply with its next restart.
   */
  restartPending: boolean;
  /**
   * The server's container may still run with env keys the panel no longer
   * gives a container (see containerMayHoldDroppedEnv). Its next restart or
   * start makes it anew without them.
   */
  envOutdated: boolean;
  /**
   * Its host hardens its servers' containers and its env turns the image's
   * autopause on (ENABLE_AUTOPAUSE): it is not started until that key is removed.
   */
  autopauseRefused: boolean;
  /**
   * Ports of its own that another server of its host reserves: it is not
   * started until one of the two has another one. Absent when there are none.
   */
  portsTaken?: number[];
  /**
   * Its host hardens its servers' containers, and its container runs, made
   * before (no hardened label): Docker's own restarts start it as it is, the
   * panel's next start or restart makes it anew, hardened. False for a
   * stopped server: its next start makes its kept container anew anyway.
   */
  hardeningPending: boolean;
  /** A restart that is planned for later (see scheduled-restart.service). */
  scheduledRestart?: RestartPlanInfo;
  /**
   * False while the server's node cannot be reached: `status` is then what
   * was stored last, and no action is offered.
   */
  hostReachable: boolean;
  /** False: routed, running, and its host's router is not: players cannot reach it by name. */
  reachable?: false;
}

/**
 * Whether the server runs with something older than what is saved: settings
 * changed since it was started, or changes to server.properties that wait to
 * be written. Its next restart applies both.
 */
export function isRestartPending(
  server: Pick<IServer, "status" | "configRevision" | "runningRevision" | "pendingProperties">,
): boolean {
  return (
    server.status === "running" &&
    ((server.configRevision ?? 0) !== (server.runningRevision ?? 0) ||
      (server.pendingProperties?.length ?? 0) > 0)
  );
}

/**
 * The server's status, brought in line with its container first.
 */
export async function getServerStatus(serverId: string): Promise<ServerStatusInfo> {
  await connectDB();

  const observed = await syncServerStatus(serverId);
  // The whole record: whether its env turns autopause on is read from it too (one read).
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server || !observed) throw new Error("Server not found");
  const hardens = (await hostHardens(server.host)) === true;
  const portsTaken = await portsTakenFrom(server);

  const startedAt =
    observed.kind === "present" && observed.running && observed.startedAt
      ? Date.parse(observed.startedAt)
      : NaN;

  const crash = server.crash;
  const crashMatters =
    !!crash &&
    (!!crash.halted ||
      Date.now() - new Date(crash.lastAt).getTime() <= CRASH_STREAK_GAP_MS);

  return {
    status: server.status,
    containerStatus: server.containerStatus,
    uptime: Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : undefined,
    crash:
      crash && crashMatters
        ? {
            count: crash.count,
            lastAt: new Date(crash.lastAt).toISOString(),
            lastExitCode: crash.lastExitCode,
            halted: !!crash.halted,
            limit: CRASH_LOOP_LIMIT,
          }
        : undefined,
    restartPending: isRestartPending(server),
    // Read from the container itself (kept-container): the keys a container
    // made before the panel dropped them are in each of its processes, as root
    // before the game drops to its user (when Docker restarts it on its own,
    // in the image's healthcheck), whatever the record says by now. Its next
    // start makes it anew: the admin is told until then.
    envOutdated:
      observed.kind === "present" && !!server.containerId
        ? await containerHoldsDroppedEnv(server, server.containerId)
        : false,
    // Its container lacks the hardened label while its host hardens: made
    // before. Docker's own restarts (a crash, a reboot) start it as it is;
    // the panel's next start or restart makes it anew, hardened. Told from
    // the look the sync took (no second inspect), and only while it runs: a
    // stopped server's kept container is made anew by the panel's next start.
    hardeningPending:
      hardens &&
      observed.kind === "present" &&
      observed.running &&
      !!server.containerId &&
      observed.labels[HARDENED_LABEL] !== "true",
    autopauseRefused: hardens && serverEnablesAutopause(server),
    ...(portsTaken.length > 0 ? { portsTaken } : {}),
    scheduledRestart: restartPlanInfo(server.scheduledRestart),
    hostReachable: isHostReachable(server),
    ...(server.route && server.status === "running" && routerIsDown(server.host ?? LOCAL_HOST_ID)
      ? { reachable: false as const }
      : {}),
    // What the last start did with the players' addresses; the page's line follows it, not its own render.
    ...(server.route ? { routeProxy: { proxy: server.route.proxy, why: server.route.why } } : {}),
  };
}

/** The last answer of the host's router says it does not run. No answer yet: not known to be down. */
export function routerIsDown(hostId: string): boolean {
  const last = lastRoutingState(hostId);
  return !!last && last.state.router !== "running";
}

// ---------------------------------------------------------------------------
// ADVANCED
// ---------------------------------------------------------------------------

export async function fetchLogs(
  serverId: string,
  lines?: number,
): Promise<LogEntry[]> {
  await connectDB();

  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  if (!server.containerId) return [];

  // What a request asked for, held to what a host hands out.
  const entries = await hostFor(server).containers.tailLogs(server.containerId, logTailLines(lines));
  return entries.map((entry) => ({
    stream: entry.stream,
    timestamp: entry.timestamp ? new Date(entry.timestamp) : null,
    message: entry.message,
  }));
}

export async function sendConsoleCommand(
  serverId: string,
  command: string,
): Promise<void> {
  await connectDB();

  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  if (!server.containerId || server.status !== "running") {
    throw new Error("Server is not running");
  }

  await hostFor(server).containers.sendLine(server.containerId, command);
}

/**
 * Whether a new server could have this port, as far as the database and
 * Docker's list of containers say: the create page's check while the user
 * types. It starts nothing on the host; creating the server asks in full
 * (see port-check.service).
 */
export async function isPortAvailable(port: number, host?: string): Promise<boolean> {
  return (await findPortUse({ ports: [port], quick: true, host })) === null;
}

/** What a new server's ports are decided by, as the create page has them. */
export interface NewServerPorts {
  port: number;
  rconPort?: number | null;
  /** Reached by name: no game port of its own. */
  routed?: boolean;
}

/**
 * The first port a new server with these settings would publish that is in
 * use on the host, or null: every port its container would publish
 * (publishedPorts, as the deploy publishes them), checked as isPortAvailable
 * checks one. Says which port and its protocol, never whose it is.
 */
export async function publishedPortInUse(
  settings: NewServerPorts,
  host?: string,
): Promise<Pick<PortUse, "port" | "protocol"> | null> {
  const routed = settings.routed === true;
  const port = routed ? ROUTER_PORT : settings.port;
  if (!isPortNumber(port) || (settings.rconPort != null && !isPortNumber(settings.rconPort))) {
    throw badRequest("A port must be a whole number between 1 and 65535");
  }
  const ports = publishedPorts({ port, rconPort: settings.rconPort, routed });
  const use = await findPortUse({ ports, quick: true, host });
  return use ? { port: use.port, protocol: use.protocol } : null;
}

export async function getRamRemaining(): Promise<{
  total: number;
  used: number;
  available: number;
}> {
  const { total, free } = await getLocalHost().system.memory();
  return { total, used: total - free, available: free };
}
