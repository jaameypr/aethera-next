import "server-only";

import crypto from "node:crypto";
import { connectDB } from "@/lib/db/connection";
import {
  InstalledModuleModel,
  type IInstalledModule,
} from "@/lib/db/models/installed-module";
import {
  getOrchestrator,
  getDockerClient,
} from "@/lib/docker/orchestrator";
import {
  startContainer,
  stopContainer,
  removeContainer,
  inspectContainer,
} from "@pruefertit/docker-orchestrator";
import {
  getRegistryModule,
  fetchManifest,
} from "@/lib/services/module-registry.service";
import { provisionApiKey, ensureInternalApiKey } from "@/lib/services/module-auth.service";
import { getDataDir, getBackupDir } from "@/lib/docker/storage";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { findPortUse } from "@/lib/services/port-check.service";
import { withServerNamesLock } from "@/lib/services/server-folders.service";
import type { ModuleManifest, InstalledModuleResponse } from "@/lib/api/types";

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const CONTAINER_PREFIX = "aethera-mod-";
const NETWORK = "aethera-net";
const LABEL_PREFIX = "aethera.module";
const MODULE_PORT_RANGE_START = 4000;
/** How many ports from the start one allocation looks at before it gives up. */
const MODULE_PORT_RANGE_SIZE = 2000;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function moduleContainerName(moduleId: string): string {
  return `${CONTAINER_PREFIX}${moduleId}`;
}

/**
 * The host port an installed module is about to be deployed with: the one it
 * has, if nothing else took it meanwhile, else the next free one from
 * MODULE_PORT_RANGE_START. Free is one that no other module has, no game
 * server of this machine has (its game or RCON port), and the machine does
 * not answer as taken (findPortUse, which the servers' ports are checked with
 * too). It is written to the module's record in the same step, under the lock
 * the creates and port changes on this machine hold: from then on it is the
 * module's, before its image is pulled, and while it is stopped.
 */
export async function takeModulePort(moduleId: string): Promise<number> {
  await connectDB();
  return withServerNamesLock(LOCAL_HOST_ID, async () => {
    const free = async (port: number) =>
      (await findPortUse({ ports: [port], host: LOCAL_HOST_ID, exceptModuleId: moduleId })) === null;
    const own = (await InstalledModuleModel.findOne({ moduleId }).select("assignedPort").lean())?.assignedPort;
    if (own && (await free(own))) return own;

    for (let port = MODULE_PORT_RANGE_START; port < MODULE_PORT_RANGE_START + MODULE_PORT_RANGE_SIZE; port++) {
      if (port === own || !(await free(port))) continue;
      const written = await InstalledModuleModel.updateOne({ moduleId }, { $set: { assignedPort: port } });
      if (written.matchedCount === 0) throw new Error(`Module "${moduleId}" is not installed`);
      return port;
    }
    throw new Error(
      `There is no free port from ${MODULE_PORT_RANGE_START} to ${MODULE_PORT_RANGE_START + MODULE_PORT_RANGE_SIZE - 1} for the module`,
    );
  });
}

function buildMongoUri(dbName: string): string {
  const baseUri = process.env.MONGODB_URI;
  if (!baseUri) throw new Error("MONGODB_URI not configured");

  // Replace the database name in the URI
  // mongodb://user:pass@host:port/aethera?authSource=admin
  // → mongodb://user:pass@host:port/{dbName}?authSource=admin
  return baseUri.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
}

function toResponse(doc: IInstalledModule): InstalledModuleResponse {
  return {
    _id: doc._id.toString(),
    moduleId: doc.moduleId,
    name: doc.name,
    version: doc.version,
    type: doc.type,
    exposure: doc.exposure ?? "none",
    status: doc.status,
    manifest: doc.manifest as unknown as ModuleManifest,
    savedConfig: Object.fromEntries(
      doc.config.map((c) => [c.key, c.secret ? (c.value ? "__SECRET_SET__" : "") : c.value]),
    ),
    internalUrl: doc.internalUrl,
    publicUrl: doc.publicUrl,
    assignedPort: doc.assignedPort,
    errorMessage: doc.errorMessage,
    sidebar: doc.sidebar,
    permissions: doc.permissions,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/*  Queries                                                            */
/* ------------------------------------------------------------------ */

export async function listInstalledModules(): Promise<
  InstalledModuleResponse[]
> {
  await connectDB();
  const docs = await InstalledModuleModel.find().sort({ name: 1 }).lean();
  return docs.map(toResponse);
}

export async function getInstalledModule(
  moduleId: string,
): Promise<InstalledModuleResponse | null> {
  await connectDB();
  const doc = await InstalledModuleModel.findOne({ moduleId }).lean();
  return doc ? toResponse(doc) : null;
}

/**
 * Return sidebar items from all running modules.
 * Used by the layout to build dynamic navigation. `exposure` says whether the
 * module has a UI of its own to open (public), as /api/modules/<id>/launch asks.
 */
export async function getModuleSidebarItems(): Promise<
  Array<{
    moduleId: string;
    label: string;
    icon: string;
    description?: string;
    type: "docker" | "code";
    exposure: "public" | "internal" | "none";
  }>
> {
  await connectDB();
  const modules = await InstalledModuleModel.find({
    status: "running",
  }).lean();

  return modules.flatMap((mod) =>
    mod.sidebar.map((item) => ({
      moduleId: mod.moduleId,
      label: item.label,
      icon: item.icon,
      description: item.description,
      type: mod.type,
      exposure: mod.exposure ?? "none",
    })),
  );
}

/* ------------------------------------------------------------------ */
/*  Install                                                            */
/* ------------------------------------------------------------------ */

export async function installModule(
  moduleId: string,
  version: string,
  userId: string,
  userConfig?: Record<string, string>,
): Promise<InstalledModuleResponse> {
  await connectDB();

  // Check if already installed
  const existing = await InstalledModuleModel.findOne({ moduleId });
  if (existing) throw new Error(`Module "${moduleId}" is already installed`);

  // Fetch registry entry & manifest
  const registryEntry = await getRegistryModule(moduleId);
  if (!registryEntry) throw new Error(`Module "${moduleId}" not found in registry`);

  const versionEntry = registryEntry.versions.find(
    (v) => v.version === version,
  );
  if (!versionEntry) {
    throw new Error(
      `Version "${version}" not found for module "${moduleId}"`,
    );
  }

  const manifest = await fetchManifest(versionEntry.manifestUrl);

  // Create DB record (status: installing)
  const doc = await InstalledModuleModel.create({
    moduleId: manifest.id,
    name: manifest.name,
    version: manifest.version,
    type: manifest.type,
    exposure: manifest.exposure ?? (manifest.type === "code" ? "none" : "internal"),
    status: "installing",
    manifest: JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>,
    config: buildEnvConfig(manifest, userConfig),
    sidebar: manifest.sidebar?.items ?? [],
    permissions: (manifest.permissions ?? []).map((p) => p.name),
    installedBy: userId,
  });

  try {
    if (manifest.type === "docker") {
      await deployDockerModule(doc as IInstalledModule, manifest);
    }

    doc.status = "running";
    await doc.save();

    // Auto-provision API key if the module supports it
    if (manifest.auth?.strategy === "api_key") {
      scheduleApiKeyProvisioning(manifest.id);
    }
  } catch (err) {
    doc.status = "error";
    doc.errorMessage = err instanceof Error ? err.message : "Install failed";
    await doc.save();
    throw err;
  }

  return toResponse(doc as IInstalledModule);
}

/* ------------------------------------------------------------------ */
/*  Uninstall                                                          */
/* ------------------------------------------------------------------ */

export async function uninstallModule(moduleId: string): Promise<void> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId });
  if (!doc) throw new Error(`Module "${moduleId}" is not installed`);

  doc.status = "uninstalling";
  await doc.save();

  try {
    if (doc.type === "docker" && doc.containerId) {
      const docker = await getDockerClient();
      try {
        await stopContainer(docker, doc.containerId, 30);
      } catch {
        // Container may already be stopped
      }
      await removeContainer(docker, doc.containerId);
    }
  } catch (err) {
    console.error(`Error removing container for ${moduleId}:`, err);
  }

  // Drop the module's dedicated database if it had one
  const manifest = doc.manifest as unknown as ModuleManifest;
  if (manifest.database?.name) {
    try {
      const mongoose = await import("mongoose");
      const uri = buildMongoUri(manifest.database.name);
      const conn = await mongoose.default.createConnection(uri).asPromise();
      await conn.dropDatabase();
      await conn.close();
      console.log(`[module-manager] Dropped database ${manifest.database.name} for ${moduleId}`);
    } catch (err) {
      console.error(`Error dropping database for ${moduleId}:`, err);
    }
  }

  await InstalledModuleModel.deleteOne({ moduleId });
}

/* ------------------------------------------------------------------ */
/*  Start / Stop                                                       */
/* ------------------------------------------------------------------ */

export async function startModule(
  moduleId: string,
): Promise<InstalledModuleResponse> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId });
  if (!doc) throw new Error(`Module "${moduleId}" is not installed`);
  if (doc.status === "running") throw new Error("Module is already running");

  if (doc.type === "docker") {
    const manifest = doc.manifest as unknown as ModuleManifest;
    if (doc.containerId) {
      // Remove the existing container so it's re-created with current env vars
      const docker = await getDockerClient();
      try {
        await removeContainer(docker, doc.containerId);
      } catch {
        // Container may already be gone — proceed to re-deploy
      }
      doc.containerId = undefined;
    }
    await deployDockerModule(doc, manifest);
  }

  doc.status = "running";
  doc.errorMessage = undefined;
  await doc.save();

  return toResponse(doc);
}

export async function stopModule(
  moduleId: string,
): Promise<InstalledModuleResponse> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId });
  if (!doc) throw new Error(`Module "${moduleId}" is not installed`);
  if (doc.status === "stopped") throw new Error("Module is already stopped");

  if (doc.type === "docker" && doc.containerId) {
    const docker = await getDockerClient();
    await stopContainer(docker, doc.containerId, 30);
  }

  doc.status = "stopped";
  await doc.save();

  return toResponse(doc);
}

/* ------------------------------------------------------------------ */
/*  Update                                                             */
/* ------------------------------------------------------------------ */

export async function updateModule(
  moduleId: string,
  targetVersion: string,
): Promise<InstalledModuleResponse> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId });
  if (!doc) throw new Error(`Module "${moduleId}" is not installed`);

  const registryEntry = await getRegistryModule(moduleId);
  if (!registryEntry) throw new Error(`Module "${moduleId}" not found in registry`);

  const versionEntry = registryEntry.versions.find(
    (v) => v.version === targetVersion,
  );
  if (!versionEntry) {
    throw new Error(`Version "${targetVersion}" not found`);
  }

  const manifest = await fetchManifest(versionEntry.manifestUrl);

  doc.status = "updating";
  await doc.save();

  try {
    // Stop & remove old container
    if (doc.type === "docker" && doc.containerId) {
      const docker = await getDockerClient();
      try {
        await stopContainer(docker, doc.containerId, 30);
      } catch {
        /* already stopped */
      }
      await removeContainer(docker, doc.containerId);
      doc.containerId = undefined;
    }

    // Deploy new version
    doc.version = manifest.version;
    doc.manifest = manifest as unknown as Record<string, unknown>;
    doc.sidebar = manifest.sidebar?.items ?? [];
    doc.permissions = (manifest.permissions ?? []).map((p) => p.name);

    if (manifest.type === "docker") {
      await deployDockerModule(doc, manifest);
    }

    doc.status = "running";
    doc.errorMessage = undefined;
    await doc.save();
  } catch (err) {
    doc.status = "error";
    doc.errorMessage = err instanceof Error ? err.message : "Update failed";
    await doc.save();
    throw err;
  }

  return toResponse(doc);
}

/* ------------------------------------------------------------------ */
/*  Reinstall                                                          */
/* ------------------------------------------------------------------ */

/**
 * Reinstall a module by stopping and removing the existing container, then
 * redeploying it using the stored manifest and config. All env vars
 * (including secrets and API keys) are preserved. The module database and
 * volumes are never touched.
 */
export async function reinstallModule(
  moduleId: string,
  options: ModuleImageOptions & { onImage?: (how: ModuleImageWay) => void } = {},
): Promise<InstalledModuleResponse> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId });
  if (!doc) throw new Error(`Module "${moduleId}" is not installed`);

  if (doc.type !== "docker") {
    throw new Error(`Reinstall is only supported for docker modules`);
  }

  if (["installing", "updating", "uninstalling"].includes(doc.status)) {
    throw new Error(
      `Cannot reinstall while module is in "${doc.status}" state`,
    );
  }

  const manifest = doc.manifest as unknown as ModuleManifest;

  doc.status = "updating";
  await doc.save();

  try {
    // Stop and remove the old container. Guard against containers that are
    // already gone (e.g. module is in "error" state because container died).
    if (doc.containerId) {
      const docker = await getDockerClient();
      try {
        await stopContainer(docker, doc.containerId, 30);
      } catch {
        /* already stopped or gone */
      }
      try {
        await removeContainer(docker, doc.containerId);
      } catch {
        /* already removed */
      }
    }

    // Clear all stale container metadata before redeploying so health checks
    // and the detail page cannot reference the dead container on failure.
    doc.containerId = undefined;
    doc.containerName = undefined;
    doc.internalUrl = undefined;

    // Redeploy: config is untouched, a public module keeps its port.
    await deployDockerModule(doc, manifest, options);

    doc.status = "running";
    doc.errorMessage = undefined;
    await doc.save();
  } catch (err) {
    doc.status = "error";
    doc.errorMessage =
      err instanceof Error ? err.message : "Reinstall failed";
    await doc.save();
    throw err;
  }

  return toResponse(doc);
}

/* ------------------------------------------------------------------ */
/*  Update config                                                      */
/* ------------------------------------------------------------------ */

export async function updateModuleConfig(
  moduleId: string,
  config: Record<string, string>,
): Promise<InstalledModuleResponse> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId });
  if (!doc) throw new Error(`Module "${moduleId}" is not installed`);

  const manifest = doc.manifest as unknown as ModuleManifest;
  const configurableKeys = new Set(
    (manifest.env?.configurable ?? []).map((e) => e.key),
  );

  // Only allow updating keys defined as configurable
  for (const [key, value] of Object.entries(config)) {
    if (!configurableKeys.has(key)) continue;

    const idx = doc.config.findIndex((c) => c.key === key);
    const def = manifest.env?.configurable?.find((e) => e.key === key);
    const secret = def?.secret ?? false;

    if (idx >= 0) {
      doc.config[idx].value = value;
    } else {
      doc.config.push({ key, value, secret });
    }
  }

  await doc.save();

  return toResponse(doc);
}

/** Update the public URL for a module. */
export async function updateModulePublicUrl(
  moduleId: string,
  publicUrl?: string,
): Promise<InstalledModuleResponse> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId });
  if (!doc) throw new Error(`Module "${moduleId}" is not installed`);

  doc.publicUrl = publicUrl || undefined;
  await doc.save();

  return toResponse(doc);
}

/* ------------------------------------------------------------------ */
/*  Health check                                                       */
/* ------------------------------------------------------------------ */

export async function checkModuleHealth(
  moduleId: string,
): Promise<{ healthy: boolean; status: string }> {
  await connectDB();

  const doc = await InstalledModuleModel.findOne({ moduleId }).lean();
  if (!doc) return { healthy: false, status: "not_installed" };
  if (doc.type !== "docker" || !doc.internalUrl) {
    return { healthy: doc.status === "running", status: doc.status };
  }

  const manifest = doc.manifest as unknown as ModuleManifest;
  const healthPath = manifest.docker?.healthCheck ?? "/api/health";

  try {
    const res = await fetch(`${doc.internalUrl}${healthPath}`, {
      signal: AbortSignal.timeout(5000),
    });
    return { healthy: res.ok, status: res.ok ? "healthy" : `http_${res.status}` };
  } catch {
    return { healthy: false, status: "unreachable" };
  }
}

/* ------------------------------------------------------------------ */
/*  Internal: Delayed API key provisioning                             */
/* ------------------------------------------------------------------ */

/**
 * The module container needs time to boot before we can call its API.
 * We retry a few times with increasing delay.
 */
function scheduleApiKeyProvisioning(moduleId: string): void {
  const maxRetries = 10;
  const baseDelay = 5_000; // 5s

  let attempt = 0;

  const tryProvision = async () => {
    attempt++;
    try {
      await provisionApiKey(moduleId);
      console.log(`[modules] API key provisioned for ${moduleId}`);
    } catch (err) {
      if (attempt < maxRetries) {
        const delay = baseDelay * attempt;
        console.log(
          `[modules] API key provisioning for ${moduleId} failed (attempt ${attempt}/${maxRetries}), retrying in ${delay / 1000}s`,
        );
        setTimeout(tryProvision, delay);
      } else {
        console.error(
          `[modules] API key provisioning for ${moduleId} failed after ${maxRetries} attempts:`,
          err,
        );
      }
    }
  };

  // First attempt after 10s (give container time to start)
  setTimeout(tryProvision, 10_000);
}

/* ------------------------------------------------------------------ */
/*  Internal: Docker deployment                                        */
/* ------------------------------------------------------------------ */

/** How a module's container got its image: see resolveModuleImage. */
export type ModuleImageWay = "image" | "rebuilt" | "pulled";

export interface ModuleImageOptions {
  /**
   * After a move of the panel: a module takes the image that came in the
   * bundle when it is on this machine. A module built here
   * (`aethera-mod-<id>:<version>`) is rebuilt from its repository only when
   * it is not; a module that names its image is pulled only then.
   */
  reuseLocalImage?: boolean;
}

/**
 * The ref the container of a module that names its image is made from: the
 * one the orchestrator makes of name and tag (its buildContainerConfig takes
 * the name up to the first colon). Its deploy pulls the image only when this
 * ref is not here.
 */
export function pulledImageRef(image: string, tag: string): string {
  return `${image.includes(":") ? image.split(":")[0] : image}:${tag}`;
}

/**
 * The image a module's container is made from: the one the manifest names
 * (pulled when the container is made, if it is not here), or one built here
 * from the module's repository. With `reuseLocalImage` an image that is here
 * already is taken as it is.
 */
export async function resolveModuleImage(
  manifest: ModuleManifest,
  options: ModuleImageOptions,
  docker: {
    has: (ref: string) => Promise<boolean>;
    build: (imageName: string, imageTag: string, build: NonNullable<NonNullable<ModuleManifest["docker"]>["build"]>) => Promise<void>;
  },
): Promise<{ imageName: string; imageTag: string; builtLocally: boolean; how: ModuleImageWay }> {
  const config = manifest.docker;
  if (config?.image) {
    const imageTag = "latest";
    const ref = pulledImageRef(config.image, imageTag);
    if (options.reuseLocalImage && (await docker.has(ref))) {
      console.log(`[module-manager] Using the image ${ref} that is here for ${manifest.id}`);
      return { imageName: config.image, imageTag, builtLocally: false, how: "image" };
    }
    return { imageName: config.image, imageTag, builtLocally: false, how: "pulled" };
  }
  if (config?.build) {
    const imageName = `aethera-mod-${manifest.id}`;
    const imageTag = manifest.version;
    if (options.reuseLocalImage && (await docker.has(`${imageName}:${imageTag}`))) {
      console.log(`[module-manager] Using the image ${imageName}:${imageTag} that is here for ${manifest.id}`);
      return { imageName, imageTag, builtLocally: true, how: "image" };
    }
    await docker.build(imageName, imageTag, config.build);
    return { imageName, imageTag, builtLocally: true, how: "rebuilt" };
  }
  throw new Error("Module manifest must specify docker.image or docker.build");
}

async function hasLocalImage(ref: string): Promise<boolean> {
  try {
    const docker = await getDockerClient();
    await (docker as unknown as { getImage(ref: string): { inspect(): Promise<unknown> } }).getImage(ref).inspect();
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes and starts a module's container. Its port is in its record before
 * (takeModulePort); one it was given for a container that could not be made is
 * taken from the record again, one it had before stays its own.
 */
async function deployDockerModule(
  doc: IInstalledModule,
  manifest: ModuleManifest,
  options: ModuleImageOptions & { onImage?: (how: ModuleImageWay) => void } = {},
): Promise<void> {
  const had = doc.assignedPort;
  let given: number | undefined;
  try {
    await makeModuleContainer(doc, manifest, options, async () => (given = await takeModulePort(doc.moduleId)));
  } catch (err) {
    if (given !== undefined && given !== had) {
      await InstalledModuleModel.updateOne(
        { moduleId: doc.moduleId, assignedPort: given },
        { $unset: { assignedPort: 1 } },
      ).catch((e) => console.error(`[module-manager] The port ${given} of ${manifest.id} could not be given back:`, e));
    }
    throw err;
  }
}

async function makeModuleContainer(
  doc: IInstalledModule,
  manifest: ModuleManifest,
  options: ModuleImageOptions & { onImage?: (how: ModuleImageWay) => void },
  takePort: () => Promise<number>,
): Promise<void> {
  if (!manifest.docker) {
    throw new Error("Docker config missing in manifest");
  }

  const containerNameStr = moduleContainerName(manifest.id);
  const containerPort = manifest.docker.port;
  const docker = manifest.docker;
  const exposure = manifest.exposure ?? "internal";

  // Resolve image: either pre-built or build from source
  const { imageName, imageTag, builtLocally, how } = await resolveModuleImage(manifest, options, {
    has: hasLocalImage,
    build: buildImageFromRepo,
  });
  options.onImage?.(how);

  // Only public modules (those with a web UI) have a host port
  let hostPort: number | undefined;
  const ports: Array<{ container: number; protocol: "tcp" | "udp"; host?: number }> = [];

  if (exposure === "public") {
    hostPort = await takePort();
    ports.push({ host: hostPort, container: containerPort, protocol: "tcp" as const });
    console.log(`[module-manager] Public module: host port ${hostPort} for ${manifest.id}`);
  } else {
    console.log(`[module-manager] Internal module: no host port for ${manifest.id}`);
  }

  // The panel only accepts module calls that carry the shared key, so the
  // container must never start without one. Every caller saves `doc` afterwards.
  if (ensureInternalApiKey(manifest, doc.config)) {
    console.log(`[module-manager] Generated missing AETHERA_API_KEY for ${manifest.id}`);
  }

  // Build environment variables
  const env = buildContainerEnv(manifest, doc);

  // Build volume mounts (named volumes from manifest)
  const volumes = Object.entries(docker.volumes ?? {}).map(
    ([name, target]) => ({
      name: `aethera-mod-${manifest.id}-${name}`,
      target,
    }),
  );

  // Auto bind mounts for storage directories
  const autoKeys = new Set(manifest.env?.auto ?? []);
  const autoBinds: string[] = [];
  if (autoKeys.has("AETHERA_DATA_DIR")) {
    autoBinds.push(`${getDataDir()}:/aethera/data`);
  }
  if (autoKeys.has("AETHERA_BACKUP_DIR")) {
    autoBinds.push(`${getBackupDir()}:/aethera/backups`);
  }

  const fullImageRef = `${imageName}:${imageTag}`;
  const labels: Record<string, string> = {
    [`${LABEL_PREFIX}.id`]: manifest.id,
    [`${LABEL_PREFIX}.version`]: manifest.version,
    [`${LABEL_PREFIX}.type`]: manifest.type,
    [`${LABEL_PREFIX}.exposure`]: exposure,
    "aethera.type": "module",
  };

  let containerId: string;

  if (builtLocally) {
    // Create container directly via Dockerode — skip image pull for local builds
    const dockerClient = await getDockerClient();

    const portBindings: Record<string, Array<{ HostPort: string }>> = {};
    const exposedPorts: Record<string, object> = {};
    if (hostPort) {
      const key = `${containerPort}/tcp`;
      exposedPorts[key] = {};
      portBindings[key] = [{ HostPort: String(hostPort) }];
    }

    const envArray = Object.entries(env).map(([k, v]) => `${k}=${v}`);

    const memoryBytes = docker.resources?.memoryLimit
      ? parseMemoryLimit(docker.resources.memoryLimit)
      : undefined;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dockerode raw createContainer API is loosely typed
    const container = await (dockerClient as any).createContainer({
      name: containerNameStr,
      Image: fullImageRef,
      Env: envArray,
      ExposedPorts: exposedPorts,
      Labels: labels,
      HostConfig: {
        PortBindings: portBindings,
        RestartPolicy: { Name: "unless-stopped" },
        Binds: [
          ...volumes.map((v) => `${v.name}:${v.target}`),
          ...autoBinds,
        ],
        Memory: memoryBytes,
        NetworkMode: NETWORK,
      },
    });

    await container.start();
    containerId = container.id;
    console.log(`[module-manager] Container ${containerNameStr} started (local image)`);
  } else {
    // Pre-built image — use orchestrator which handles pulling
    const orch = await getOrchestrator();
    const result = await orch.deploy({
      name: containerNameStr,
      image: imageName,
      tag: imageTag,
      env,
      ports,
      mounts: [
        ...volumes.map((v) => ({
          type: "volume" as const,
          source: v.name,
          target: v.target,
          readOnly: false,
        })),
        ...(autoBinds.map((b) => {
          const [source, target] = b.split(":");
          return { type: "bind" as const, source, target, readOnly: false };
        })),
      ],
      labels,
      restartPolicy: "unless-stopped",
      resources: docker.resources
        ? {
            memory: docker.resources.memoryLimit
              ? { limit: docker.resources.memoryLimit }
              : undefined,
            cpu: docker.resources.cpuLimit
              ? { nanoCpus: docker.resources.cpuLimit }
              : undefined,
          }
        : undefined,
      stopTimeout: 30,
    });
    containerId = result.containerId;
  }

  doc.containerId = containerId;
  doc.containerName = containerNameStr;
  doc.assignedPort = hostPort;
  doc.internalUrl = `http://${containerNameStr}:${containerPort}`;
}

/** Parse memory limit string (e.g. "512m", "1g") to bytes. */
function parseMemoryLimit(limit: string): number {
  const match = limit.match(/^(\d+)\s*([kmgt]?)b?$/i);
  if (!match) return 0;
  const value = parseInt(match[1], 10);
  const unit = (match[2] || "").toLowerCase();
  const multipliers: Record<string, number> = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };
  return value * (multipliers[unit] ?? 1);
}

/**
 * Build a Docker image from a git repository using the Docker Engine API directly.
 */
async function buildImageFromRepo(
  imageName: string,
  imageTag: string,
  build: NonNullable<ModuleManifest["docker"]>["build"] & object,
): Promise<void> {
  const http = await import("node:http");
  const branch = build.branch ?? "main";
  const dockerfile = build.dockerfile ?? "Dockerfile";
  const fullTag = `${imageName}:${imageTag}`;
  const remoteUrl = `${build.repository}#${branch}`;

  console.log(`[module-manager] Building image ${fullTag} from ${remoteUrl}`);

  const query = new URLSearchParams({
    t: fullTag,
    dockerfile,
    remote: remoteUrl,
  });

  // Call Docker Engine API directly via Unix socket
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: "/var/run/docker.sock",
        path: `/build?${query.toString()}`,
        method: "POST",
        headers: { "Content-Type": "application/tar" },
      },
      (res) => {
        const errors: string[] = [];
        res.on("data", (chunk: Buffer) => {
          const lines = chunk.toString().split("\n").filter(Boolean);
          for (const line of lines) {
            try {
              const event = JSON.parse(line);
              if (event.stream) {
                const msg = event.stream.trim();
                if (msg) console.log(`[module-manager] ${msg}`);
              }
              if (event.error) {
                console.error("[module-manager] Build error:", event.error);
                errors.push(event.error);
              }
            } catch {
              // non-JSON line, ignore
            }
          }
        });
        res.on("end", () => {
          if (errors.length > 0) reject(new Error(errors.join("\n")));
          else resolve();
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });

  // Verify image exists
  const docker = await getDockerClient();
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dockerode getImage is loosely typed
    const img = (docker as any).getImage(fullTag);
    await img.inspect();
    console.log(`[module-manager] Image ${fullTag} verified`);
  } catch {
    throw new Error(`Image ${fullTag} not found after build`);
  }
}

/* ------------------------------------------------------------------ */
/*  Internal: Environment variable building                            */
/* ------------------------------------------------------------------ */

function buildContainerEnv(
  manifest: ModuleManifest,
  doc: IInstalledModule,
): Record<string, string> {
  const env: Record<string, string> = {
    NODE_ENV: "production",
  };

  // Auto env vars
  const autoKeys = new Set(manifest.env?.auto ?? []);

  if (autoKeys.has("MONGODB_URI") && manifest.database?.name) {
    env.MONGODB_URI = buildMongoUri(manifest.database.name);
  }

  if (autoKeys.has("AUTH_SECRET")) {
    // Generate a stable secret per module (derived from JWT_SECRET + moduleId)
    const base = process.env.JWT_SECRET || "fallback";
    env.AUTH_SECRET = crypto
      .createHmac("sha256", base)
      .update(`module:${manifest.id}`)
      .digest("hex");
  }

  // Storage dirs — use fixed container-internal paths
  if (autoKeys.has("AETHERA_DATA_DIR")) {
    env.AETHERA_DATA_DIR = "/aethera/data";
  }
  if (autoKeys.has("AETHERA_BACKUP_DIR")) {
    env.AETHERA_BACKUP_DIR = "/aethera/backups";
  }

  // User-configured env vars
  for (const entry of doc.config) {
    env[entry.key] = entry.value;
  }

  return env;
}

function buildEnvConfig(
  manifest: ModuleManifest,
  userConfig?: Record<string, string>,
): Array<{ key: string; value: string; secret: boolean }> {
  const configurable = manifest.env?.configurable ?? [];
  const result: Array<{ key: string; value: string; secret: boolean }> = [];

  for (const def of configurable) {
    let value = userConfig?.[def.key] ?? def.default ?? "";

    // Auto-generate a secure random value for secret fields left empty
    if (!value && def.secret) {
      value = crypto.randomBytes(24).toString("base64url");
      console.log(`[module-manager] Auto-generated secret for ${def.key}`);
    }

    result.push({
      key: def.key,
      value,
      secret: def.secret ?? false,
    });
  }

  return result;
}
