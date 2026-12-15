import "server-only";

import { isDeepStrictEqual } from "node:util";
import semver from "semver";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer, type IServerRoute, type ProxyKind } from "@/lib/db/models/server";
import { resolveEffectiveVersion } from "@/lib/services/minecraft-version.service";
import { HttpError } from "@/lib/api/errors";
import { PROXY_KIND_UNKNOWN, PROXY_KIND_UNKNOWN_TEXT } from "@/host/rules/routing";
import { isAtLeast } from "@/lib/utils/semver";

/**
 * The Modrinth projects that make a Fabric or NeoForge server take the PROXY
 * protocol: asked for and installed by their ids, which never change hands
 * (a slug can be given up and taken by another project).
 */
export const PROXY_MODS = {
  fabric: { id: "mfONdVnp", slug: "proxy-protocol-support" },
  neoforge: { id: "qepfBTp0", slug: "haproxycompat" },
} as const;

const MODRINTH_API = "https://api.modrinth.com/v2";
const MODRINTH_TIMEOUT_MS = 5_000;
/** A version list of one loader and Minecraft version is a few KiB; more is not read. */
const MODRINTH_ANSWER_MAX_BYTES = 1024 * 1024;
const USER_AGENT = "aethera-panel/1.0";
/** Modrinth's ids: eight letters and digits. */
const MODRINTH_ID = /^[A-Za-z0-9]{8}$/;
/** The jar's file name as it lands in mods/: a plain name, no path, at most 128 characters. */
const JAR_FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,123}\.jar$/;

/** The TYPE the server's own env sets, lowercase, or "" when it sets none. The user's env wins over the panel's TYPE in the container. */
function typeEnvOf(server: IServer): string {
  const env = server.env as unknown;
  const value = env instanceof Map ? env.get("TYPE") : (env as Record<string, unknown> | undefined | null)?.TYPE;
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * The loader the server's software is: what the image runs. That is the TYPE
 * of the server's own env when it sets one (it overrides the panel's: a
 * "spigot" server with TYPE=PURPUR runs Purpur), else for a pack the loader
 * its settings give (proxyLoader) or the pack's own, else the server's type.
 * A TYPE that is a pack's own (MODRINTH, AUTO_CURSEFORGE) leaves it to the
 * pack's loader.
 */
function loaderOf(server: IServer): string {
  const own = typeEnvOf(server);
  if (own && !PACK_TYPES.has(own)) return own;
  const packed = server.serverType === "modrinth" || server.serverType === "curseforge" || PACK_TYPES.has(own);
  return (packed ? server.proxyLoader || server.resolvedLoader : (server.serverType ?? server.modLoader) ?? undefined)?.toLowerCase() ?? "";
}

/** The image's TYPE values that install a pack: the software is the pack's loader. */
const PACK_TYPES = new Set(["modrinth", "auto_curseforge", "curseforge"]);

/** Paper takes the PROXY protocol from 1.19 on. */
function paperTakesIt(version: string | null): boolean {
  const coerced = version ? semver.coerce(version)?.version : undefined;
  return !!coerced && isAtLeast(coerced, "1.19.0");
}

interface ModrinthVersion {
  id?: unknown;
  project_id?: unknown;
  version_type?: unknown;
  files?: { primary?: unknown; filename?: unknown }[];
}

/** The answer's text, or a refusal once it is larger than `max` bytes (it is not read on). */
async function textAtMost(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`Modrinth's answer is larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * The newest release of the PROXY mod for this loader and version, or null
 * when Modrinth has none. What it answers goes into the container's
 * environment and the record, so an answer that is not what Modrinth gives
 * (another project's version, an id or file name of another shape) throws,
 * as if Modrinth were away.
 */
async function lookUpMod(
  loader: keyof typeof PROXY_MODS,
  version: string,
  fetchImpl: typeof fetch,
): Promise<{ modVersion: string; modFile: string } | null> {
  const project = PROXY_MODS[loader].id;
  const query = new URLSearchParams({
    loaders: JSON.stringify([loader]),
    game_versions: JSON.stringify([version]),
  });
  const res = await fetchImpl(`${MODRINTH_API}/project/${project}/version?${query}`, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(MODRINTH_TIMEOUT_MS),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`Modrinth answered ${res.status}`);
  const versions = JSON.parse(await textAtMost(res, MODRINTH_ANSWER_MAX_BYTES)) as unknown;
  if (!Array.isArray(versions)) throw new Error("Modrinth's answer is not a list of versions");
  const release = (versions as ModrinthVersion[]).find((v) => v?.version_type === "release");
  if (!release) return null;
  const file = release.files?.find((f) => f?.primary === true) ?? release.files?.[0];
  if (release.project_id !== project) throw new Error("Modrinth answered with another project's version");
  if (typeof release.id !== "string" || !MODRINTH_ID.test(release.id)) throw new Error("Not a Modrinth version id");
  if (typeof file?.filename !== "string" || !JAR_FILE.test(file.filename)) {
    throw new Error("Not a plain jar file name");
  }
  return { modVersion: release.id, modFile: file.filename };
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
  // Modrinth had none for this loader and version: asked again when either changes.
  if (current.modFor === modFor && current.why === "no-mod") return { name, proxy: "none", why: "no-mod", modFor };
  let found: Awaited<ReturnType<typeof lookUpMod>>;
  try {
    found = await lookUpMod(loader, version, fetchImpl);
  } catch (err) {
    console.warn(`[routing] Could not look up the PROXY mod for ${modFor}:`, err);
    return { name, proxy: "none", why: "modrinth-away" };
  }
  if (!found) return { name, proxy: "none", why: "no-mod", modFor };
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

/** What may stand before a project in MODRINTH_PROJECTS: the loader or kind it is for. */
const PROJECT_PREFIX = /^(?:datapack|fabric|forge|neoforge|paper):/i;

/**
 * The projects of MODRINTH_PROJECTS (comma or line separated) but the PROXY
 * mod, by its id or slug, also behind a loader or datapack prefix
 * (`fabric:proxy-protocol-support`) and with the image's optional marker
 * (`proxy-protocol-support?`, `mfONdVnp?:beta`): the image would install it
 * twice. A listing file (`@/path`) is not read here: the PROXY mod must not
 * be listed in one (the server's Connection settings say so).
 */
function withoutMod(projects: string | undefined, mod: { id: string; slug: string }): string[] {
  return (projects ?? "")
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => {
      const project = entry
        .replace(PROJECT_PREFIX, "")
        .split(":")[0]
        .trim()
        .replace(/\?$/, "")
        .toLowerCase();
      return entry !== "" && project !== mod.id.toLowerCase() && project !== mod.slug;
    });
}

/** The PROXY kinds the host may have on in the server's folder: the one set up and those not turned off yet. */
export function proxyKindsOn(server: Pick<IServer, "proxySetUp" | "proxyStillOn">): ProxyKind[] {
  return [...new Set([...(server.proxySetUp ? [server.proxySetUp] : []), ...(server.proxyStillOn ?? [])])];
}

/** The kind a start of the server sets up: its route's, if it takes one. */
function kindNowOf(server: Pick<IServer, "route">): ProxyKind | undefined {
  const kind = server.route?.proxy;
  return kind && kind !== "none" ? kind : undefined;
}

/**
 * The PROXY kind each software reads, by the file or mod its switch is in:
 * Paper's config is read by Paper and its forks (Purpur), the Fabric mod by
 * Fabric and Quilt (which loads Fabric's mods), NeoForge's by NeoForge.
 * Null: it reads none of them (Vanilla, Spigot, Forge).
 */
const KIND_READ: Record<string, ProxyKind | null> = {
  paper: "paper",
  purpur: "paper",
  fabric: "fabric",
  quilt: "fabric",
  neoforge: "neoforge",
  vanilla: null,
  spigot: null,
  // Forge reads no kind, and the NeoForge mod is NOT put on it (#138): it is
  // built for NeoForge's loader (the Modrinth lookup asks for that loader, and
  // for 1.20.1 the two diverge), so on Forge it can fail to load or stop the
  // server from starting, which a router's convenience does not justify. A
  // Forge server is then reached without the PROXY protocol (why: "loader"),
  // as Vanilla and Spigot are, and sees the router's address as its players'.
  forge: null,
};

/**
 * The PROXY kind the server's software reads (a pack's by its loader): the
 * switch a forged PROXY header would pass. Null when it reads none;
 * undefined when its software cannot be told (a pack whose loader is not known).
 */
export function proxyKindRead(server: IServer): ProxyKind | null | undefined {
  const loader = loaderOf(server);
  return Object.hasOwn(KIND_READ, loader) ? KIND_READ[loader] : undefined;
}

/** The kinds that may be on in the server's folder but are not the one its next deploy sets up. */
function kindsOwed(server: IServer): ProxyKind[] {
  const kindNow = kindNowOf(server);
  return proxyKindsOn(server).filter((kind) => kind !== kindNow);
}

/**
 * The kind the server's next deploy turns off (its `proxyOff`; one a deploy):
 * of those that may be on but are not the one it sets up, the one its
 * software reads first, as that is the switch a forged PROXY header would
 * pass. The others follow with later deploys.
 */
export function proxyOffOf(server: IServer): ProxyKind | undefined {
  const off = kindsOwed(server);
  const read = proxyKindRead(server);
  return (read ? off.find((kind) => kind === read) : undefined) ?? off[0];
}

/**
 * Refuses a deploy (409 PROXY_KIND_UNKNOWN) while several kinds are owed and
 * the kind the server's software reads cannot be told: whichever went first,
 * the one it reads might stay on for the whole run.
 */
export function assertProxyKindKnown(server: IServer): void {
  if (kindsOwed(server).length > 1 && proxyKindRead(server) === undefined) {
    throw new HttpError(409, PROXY_KIND_UNKNOWN_TEXT, PROXY_KIND_UNKNOWN);
  }
}

/**
 * What the server's record keeps of the PROXY kinds after a deploy that
 * succeeded: the kind it set up, or none, and those still on but for the
 * one it turned off (`turnedOff`, its `proxyOff`).
 */
export function proxyKindsAfterDeploy(
  server: IServer,
  turnedOff: ProxyKind | undefined,
): { $set: Record<string, unknown>; $unset: Record<string, 1> } {
  const kindNow = kindNowOf(server);
  const stillOn = proxyKindsOn(server).filter((kind) => kind !== kindNow && kind !== turnedOff);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  if (kindNow) $set.proxySetUp = kindNow;
  else $unset.proxySetUp = 1;
  if (stillOn.length) $set.proxyStillOn = stillOn;
  else $unset.proxyStillOn = 1;
  return { $set, $unset };
}

/**
 * The container's environment of a routed server, applied after the user's
 * own: what the router and the PROXY kind rely on is the panel's. The game
 * listens on its SERVER_PORT (the router's backend), written into
 * server.properties at each start; the PROXY protocol is expected exactly when
 * the kind takes it; the PROXY mod is the one the panel picked, once.
 */
export function routingEnv(server: IServer, env: Record<string, string>): Record<string, string> {
  const kind = server.route?.proxy ?? "none";
  const out: Record<string, string> = { ...env, SERVER_PORT: String(server.port), OVERRIDE_SERVER_PROPERTIES: "true" };
  if (kind === "paper" || kind === "neoforge") out.USES_PROXY_PROTOCOL = "true";
  else delete out.USES_PROXY_PROTOCOL;
  const modVersion = server.route?.modVersion;
  if ((kind === "fabric" || kind === "neoforge") && modVersion) {
    const projects = [...withoutMod(out.MODRINTH_PROJECTS, PROXY_MODS[kind]), `${PROXY_MODS[kind].id}:${modVersion}`];
    out.MODRINTH_PROJECTS = projects.join(",");
  }
  return out;
}
