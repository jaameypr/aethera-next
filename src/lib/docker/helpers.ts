import "server-only";

import type { ContainerConfig } from "@pruefertit/docker-orchestrator";
import type { IServer } from "../db/models/server";
import { CONTAINER_PREFIX_MC } from "@/host/container-spec";
import { CONFIG_LABEL, fingerprintConfig } from "./config-fingerprint";
import { STOP_TIMEOUT_SECONDS } from "./lifecycle-ops";
import { getDockerType } from "@/lib/config/server-types";
import { routingEnv } from "@/lib/routing/proxy";
import type { ProxyKind } from "../db/models/server";

/**
 * Deterministic container name from a server document.
 */
export function containerName(server: IServer): string {
  return `${CONTAINER_PREFIX_MC}${server.projectKey}-${server.identifier}`;
}

/**
 * The user the game runs as, given to itzg's start after the user's own env.
 * The start runs as root and then drops to UID:GID: with UID or GID 0 it stays
 * root, with SKIP_SUDO it never drops, and with SKIP_CHOWN_DATA it does not
 * give /data to the game's user. Anyone who may change a server's env could
 * so run the game as root in its container: these are the panel's. They are
 * the image's own defaults (its Dockerfile sets UID and GID to 1000).
 */
export const GAME_USER_ENV: Readonly<Record<string, string>> = {
  UID: "1000",
  GID: "1000",
  SKIP_SUDO: "false",
  SKIP_CHOWN_DATA: "false",
};

/**
 * Map IServer fields to itzg/minecraft-server environment variables.
 * Handles both legacy modLoader-based servers and new serverType-based ones,
 * including pack-driven types (CurseForge, Modrinth).
 */
export function serverEnvFromDoc(server: IServer): Record<string, string> {
  const env: Record<string, string> = {
    EULA: "TRUE",
    OVERRIDE_SERVER_PROPERTIES: "true",
  };

  // --- TYPE ---
  // serverType takes precedence over legacy modLoader
  const dockerType = getDockerType(server.serverType, server.modLoader);
  if (dockerType) env.TYPE = dockerType;

  // --- VERSION ---
  // For pack types, use the resolved MC version (not user-entered)
  const effectiveVersion = server.resolvedMinecraftVersion || server.version;
  if (effectiveVersion) env.VERSION = effectiveVersion;

  // --- Pack-specific env vars ---
  if (server.serverType === "curseforge" && server.packReference) {
    const cfKey = process.env.CURSEFORGE_API_KEY;
    if (cfKey) env.CF_API_KEY = cfKey;

    if (server.packReference.slug) env.CF_SLUG = server.packReference.slug;
    if (server.packReference.projectId) env.CF_PROJECT_ID = server.packReference.projectId;
    if (server.packReference.fileId) env.CF_FILE_ID = server.packReference.fileId;
    if (server.resolvedLoader) env.CF_MODPACK_LOADER = server.resolvedLoader.toUpperCase();
  }

  if (server.serverType === "modrinth" && server.packReference) {
    // itzg requires MODRINTH_MODPACK = slug | projectId | .mrpack URL
    const modpack =
      server.packReference.mrpackUrl ||
      server.packReference.projectId ||
      server.packReference.slug;
    if (modpack) env.MODRINTH_MODPACK = modpack;
    // Optional: pin a specific version
    if (server.packReference.versionId) env.MODRINTH_VERSION = server.packReference.versionId;
    // Download optional dependencies (mods required by the pack)
    env.MODRINTH_DOWNLOAD_DEPENDENCIES = "required";
  }

  // --- Additional mods (panel-managed overlays, re-applied on every start) ---
  if (server.additionalMods?.length) {
    const modrinthExtra = server.additionalMods.filter((m) => m.source === "modrinth");
    const cfExtra = server.additionalMods.filter((m) => m.source === "curseforge");

    if (modrinthExtra.length) {
      // MODRINTH_PROJECTS: comma-separated "projectId[:versionId]"
      env.MODRINTH_PROJECTS = modrinthExtra
        .map((m) => (m.versionId ? `${m.projectId}:${m.versionId}` : m.projectId))
        .join(",");
    }
    if (cfExtra.length) {
      // CURSEFORGE_FILES: pipe-separated "projectId[:fileId]"
      env.CURSEFORGE_FILES = cfExtra
        .map((m) => (m.fileId ? `${m.projectId}:${m.fileId}` : m.projectId))
        .join("|");
    }
  }

  // --- Exclusions (declarative, re-applied on every start — database is source of truth) ---
  if (server.excludedPackMods?.length) {
    const normal = server.excludedPackMods.filter((m) => !m.isOverride);
    const overrides = server.excludedPackMods.filter((m) => m.isOverride);

    if (server.serverType === "curseforge") {
      const normalTokens = normal.map((m) => m.cfExcludeToken).filter(Boolean);
      const overrideTokens = overrides.map((m) => m.cfExcludeToken).filter(Boolean);
      if (normalTokens.length) env.CF_EXCLUDE_MODS = normalTokens.join(",");
      if (overrideTokens.length) env.CF_OVERRIDES_EXCLUSIONS = overrideTokens.join(",");
    } else if (server.serverType === "modrinth") {
      const normalTokens = normal.map((m) => m.filenameToken).filter(Boolean);
      const overrideTokens = overrides.map((m) => m.filenameToken).filter(Boolean);
      if (normalTokens.length) env.MODRINTH_EXCLUDE_FILES = normalTokens.join(",");
      if (overrideTokens.length) env.MODRINTH_OVERRIDES_EXCLUSIONS = overrideTokens.join(",");
    }
  }

  // --- Loader version (Forge/Fabric/NeoForge/Quilt) ---
  if (server.resolvedLoaderVersion) {
    if (server.serverType === "forge" || server.modLoader === "forge") {
      env.FORGE_VERSION = server.resolvedLoaderVersion;
    } else if (server.serverType === "fabric" || server.modLoader === "fabric") {
      env.FABRIC_LOADER_VERSION = server.resolvedLoaderVersion;
    } else if (server.serverType === "neoforge") {
      env.NEOFORGE_VERSION = server.resolvedLoaderVersion;
    } else if (server.serverType === "quilt") {
      env.QUILT_LOADER_VERSION = server.resolvedLoaderVersion;
    }
  }

  // --- Resources ---
  if (server.memory) env.MEMORY = `${server.memory}M`;
  if (server.port) env.SERVER_PORT = String(server.port);

  if (server.rconPort) {
    env.RCON_PORT = String(server.rconPort);
    env.ENABLE_RCON = "true";
  }

  if (server.javaArgs) env.JVM_XX_OPTS = server.javaArgs;

  // --- Server properties ---
  // Not here. Given as environment, the image writes them into
  // server.properties on every start, over whatever the game, a mod or the
  // user changed in the file since. The file is the truth: the panel edits
  // it directly (see server-properties.service). Only the port and RCON
  // above stay the panel's, which is why OVERRIDE_SERVER_PROPERTIES is on.

  // --- User-defined env vars (override all above) ---
  if (server.env) {
    if (server.env instanceof Map) {
      server.env.forEach((value, key) => {
        env[key] = String(value);
      });
    } else {
      Object.assign(env, server.env);
    }
  }

  // --- The user the game runs as (the panel's, over the user's own) ---
  Object.assign(env, GAME_USER_ENV);

  return env;
}

/**
 * The configuration without the game's user in its env, to stamp: it is the
 * same for every container and the image's own default, so a container made
 * before the panel set it runs as the same user and stays the same one. One
 * made with the user's own UID, GID or SKIP_* in its env does not: its stamp
 * held them, and it is made anew.
 */
function withoutGameUser<T extends { env?: Record<string, string> }>(config: T): T {
  if (!config.env) return config;
  const env = { ...config.env };
  for (const key of Object.keys(GAME_USER_ENV)) delete env[key];
  return { ...config, env };
}

/**
 * Build a full ContainerConfig from a server document and a host data directory.
 */
export function deployConfigFromDoc(
  server: IServer,
  dataDir: string,
): ContainerConfig & { routing?: { proxy: ProxyKind | "none" }; proxyOff?: ProxyKind } {
  // A routed server is reached through its host's router: it publishes no game port.
  const routed = !!server.route;
  const ports: ContainerConfig["ports"] = routed
    ? []
    : [{ container: server.port, host: server.port, protocol: "tcp" as const }];

  if (server.rconPort) {
    ports.push({
      container: server.rconPort,
      host: server.rconPort,
      protocol: "tcp" as const,
    });
  }

  const config: ContainerConfig & { routing?: { proxy: ProxyKind | "none" }; proxyOff?: ProxyKind } = {
    preset: "minecraft",
    name: containerName(server),
    image: server.image,
    // For itzg, use java{n} tag to select the correct JDK bundled in that image variant
    tag: (server.image === "itzg/minecraft-server" && server.javaVersion)
      ? `java${server.javaVersion}`
      : server.tag,
    env: routed ? routingEnv(server, serverEnvFromDoc(server)) : serverEnvFromDoc(server),
    ports,
    mounts: [
      {
        type: "bind" as const,
        source: dataDir,
        target: "/data",
        readOnly: false,
      },
    ],
    labels: {
      "aethera.type": server.runtime,
      "aethera.identifier": server.identifier,
      "aethera.project": server.projectKey,
    },
    restartPolicy: "unless-stopped",
    resources: {
      // JVM needs headroom beyond -Xmx for metaspace, native memory, GC, etc.
      memory: { limit: `${server.memory + 1024}m` },
      ...(server.cpus != null ? { cpu: { nanoCpus: server.cpus } } : {}),
    },
    stopTimeout: STOP_TIMEOUT_SECONDS,
    interactive: true,
  };

  // Part of what the container is made of, so before the stamp.
  if (server.route) config.routing = { proxy: server.route.proxy ?? "none" };

  // Stamped last, so it covers everything above but the game's user.
  config.labels = { ...config.labels, [CONFIG_LABEL]: fingerprintConfig(withoutGameUser(config)) };

  // What is to be turned off first is no part of the container: after the stamp.
  const kindNow = server.route?.proxy && server.route.proxy !== "none" ? server.route.proxy : undefined;
  if (server.proxySetUp && server.proxySetUp !== kindNow) config.proxyOff = server.proxySetUp;
  return config;
}
