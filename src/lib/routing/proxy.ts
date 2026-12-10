import "server-only";

import { isDeepStrictEqual } from "node:util";
import semver from "semver";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer, type IServerRoute } from "@/lib/db/models/server";
import { resolveEffectiveVersion } from "@/lib/services/minecraft-version.service";
import { isAtLeast } from "@/lib/utils/semver";

/** The Modrinth projects that make a Fabric or NeoForge server take the PROXY protocol. */
export const PROXY_MODS = { fabric: "proxy-protocol-support", neoforge: "haproxycompat" } as const;

const MODRINTH_API = "https://api.modrinth.com/v2";
const MODRINTH_TIMEOUT_MS = 5_000;
const USER_AGENT = "aethera-panel/1.0";

/** The loader the server's software is: a pack's own loader for a pack, else its type. */
function loaderOf(server: IServer): string {
  const packed = server.serverType === "modrinth" || server.serverType === "curseforge";
  return (packed ? server.resolvedLoader : (server.serverType ?? server.modLoader) ?? undefined)?.toLowerCase() ?? "";
}

/** Paper takes the PROXY protocol from 1.19 on. */
function paperTakesIt(version: string | null): boolean {
  const coerced = version ? semver.coerce(version)?.version : undefined;
  return !!coerced && isAtLeast(coerced, "1.19.0");
}

interface ModrinthVersion {
  id: string;
  version_type: string;
  files?: { primary?: boolean; filename: string }[];
}

/** The newest release of the PROXY mod for this loader and version, or null when Modrinth has none. */
async function lookUpMod(
  loader: keyof typeof PROXY_MODS,
  version: string,
  fetchImpl: typeof fetch,
): Promise<{ modVersion: string; modFile: string } | null> {
  const query = new URLSearchParams({
    loaders: JSON.stringify([loader]),
    game_versions: JSON.stringify([version]),
  });
  const res = await fetchImpl(`${MODRINTH_API}/project/${PROXY_MODS[loader]}/version?${query}`, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(MODRINTH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Modrinth answered ${res.status}`);
  const versions = (await res.json()) as ModrinthVersion[];
  const release = versions.find((v) => v.version_type === "release");
  const file = release?.files?.find((f) => f.primary) ?? release?.files?.[0];
  return release && file ? { modVersion: release.id, modFile: file.filename } : null;
}

/**
 * How a routed server is made ready for the router: the PROXY kind its loader
 * and version take, and for Fabric and NeoForge the mod to keep on it. The
 * Modrinth lookup is made only when the loader or version changed since.
 */
export async function proxyKindFor(
  server: IServer,
  fetchImpl: typeof fetch = fetch,
): Promise<NonNullable<IServer["route"]>> {
  const current = server.route;
  if (!current) throw new Error("The server is not routed");
  const name = current.name;
  const loader = loaderOf(server);
  const version = resolveEffectiveVersion(server);

  if (loader === "paper") {
    return paperTakesIt(version) ? { name, proxy: "paper" } : { name, proxy: "none", why: "version" };
  }
  if (loader !== "fabric" && loader !== "neoforge") return { name, proxy: "none", why: "loader" };
  if (!version) return { name, proxy: "none", why: "version" };

  const modFor = `${loader}@${version}`;
  if (current.modFor === modFor && current.modVersion && current.modFile) {
    return { name, proxy: loader, modVersion: current.modVersion, modFile: current.modFile, modFor };
  }
  let found: Awaited<ReturnType<typeof lookUpMod>>;
  try {
    found = await lookUpMod(loader, version, fetchImpl);
  } catch (err) {
    console.warn(`[routing] Could not look up the PROXY mod for ${modFor}:`, err);
    return { name, proxy: "none", why: "modrinth-away" };
  }
  if (!found) return { name, proxy: "none", why: "no-mod" };
  return { name, proxy: loader, ...found, modFor };
}

function sameRoute(a: IServerRoute, b: IServerRoute): boolean {
  const pick = (r: IServerRoute) => [r.name, r.proxy, r.why, r.modVersion, r.modFile, r.modFor];
  return isDeepStrictEqual(pick(a), pick(b));
}

/**
 * Settles the PROXY kind before a start and keeps it on the record when it
 * changed. Returns the record as it is now.
 */
export async function prepareRoute(server: IServer): Promise<IServer> {
  if (!server.route) return server;
  const route = await proxyKindFor(server);
  if (sameRoute(server.route, route)) return server;

  await connectDB();
  const set: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  for (const key of ["proxy", "why", "modVersion", "modFile", "modFor"] as const) {
    if (route[key] === undefined) unset[`route.${key}`] = 1;
    else set[`route.${key}`] = route[key];
  }
  const updated = await ServerModel.findOneAndUpdate(
    { _id: server._id, "route.name": route.name },
    { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { returnDocument: "after" },
  );
  if (updated) return updated;
  server.route = route;
  return server;
}

/** The container's environment for the kind it is routed with: added after the user's own. */
export function routingEnv(server: IServer, env: Record<string, string>): Record<string, string> {
  const route = server.route;
  if (!route?.proxy || route.proxy === "none") return env;
  const out = { ...env };
  if (route.proxy === "paper" || route.proxy === "neoforge") out.USES_PROXY_PROTOCOL = "true";
  if ((route.proxy === "fabric" || route.proxy === "neoforge") && route.modVersion) {
    const entry = `${PROXY_MODS[route.proxy]}:${route.modVersion}`;
    out.MODRINTH_PROJECTS = out.MODRINTH_PROJECTS ? `${out.MODRINTH_PROJECTS},${entry}` : entry;
  }
  return out;
}
