import { constants } from "node:fs";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../errors";
import { isServerContainer } from "../guard";
import { serverContainerName } from "../local/containers";
import { writeWhole } from "../local/write-whole";
import {
  DOMAIN_MAX,
  ROUTABLE_PART_MAX,
  ROUTE_NAME,
  ROUTE_NAME_MAX,
  ROUTE_PROXY_LABEL,
  ROUTES_MAX,
  isRoutableServer,
  routeHostname,
  routeNetworkName,
} from "../rules/routing";
import type { RoutingState, RoutingWish } from "../types";
import type { RoutingDocker } from "./docker";

export interface RoutesFile {
  mappings: Record<string, { backend: string; "proxy-protocol": boolean }>;
}

/** A routes file without routes: what a router reads when the first file built failed its check. */
export const NO_ROUTES = JSON.stringify({ mappings: {} } satisfies RoutesFile);

/**
 * The longest route the host writes, in bytes: a name of ROUTE_NAME_MAX under
 * a domain of DOMAIN_MAX, to the container of a server whose project key and
 * identifier are ROUTABLE_PART_MAX long, at a five-digit port, without PROXY.
 */
const LONGEST_ROUTE =
  JSON.stringify({
    [routeHostname("a".repeat(ROUTE_NAME_MAX), "a".repeat(DOMAIN_MAX))]: {
      backend: `${serverContainerName({ id: "", projectKey: "a".repeat(ROUTABLE_PART_MAX), identifier: "a".repeat(ROUTABLE_PART_MAX) })}:65535`,
      "proxy-protocol": false,
    },
  }).length - 2;

/**
 * The routes file at its largest: ROUTES_MAX of the longest route. So a file
 * built for a wish the guard takes never fails for its size: a refused file
 * is not written, and a stale one would stay live.
 */
export const ROUTES_FILE_MAX_BYTES = NO_ROUTES.length + ROUTES_MAX * LONGEST_ROUTE + (ROUTES_MAX - 1);

/** What the router (user 65532) needs to read routes/routes.json, whatever the umask. */
const FOLDER_MODE = 0o755;
const FILE_MODE = 0o644;

const PROXY_KINDS = new Set(["paper", "fabric", "neoforge"]);
const DEFAULT_SERVER_PORT = 25565;

export function routerDir(dataDir: string): string {
  return `${dataDir}/.aethera-router`;
}

/** The spec's pattern of a backend: a server's container of this host, and its port. */
const BACKEND = /^aethera-mc-[a-z0-9-]+:(\d{1,5})$/;

/** Whether the text is a backend the router may be given: BACKEND, with a port from 1 to 65535. */
function isBackend(text: unknown): boolean {
  const match = typeof text === "string" ? BACKEND.exec(text) : null;
  if (!match) return false;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535;
}

/** SERVER_PORT of a container's environment: 25565 when absent, null when it is no port. */
function serverPort(env: string[]): number | null {
  const entry = env.find((line) => line.startsWith("SERVER_PORT="));
  if (entry === undefined) return DEFAULT_SERVER_PORT;
  const text = entry.slice("SERVER_PORT=".length);
  if (!/^[0-9]{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * The routes file for a wish, built only from what the host's own containers
 * say: a route whose server does not pass every check is left out, with the
 * reason, and the others are written. A name the wish holds twice is routed
 * to neither server: no entry is ever written over another, and the order of
 * the wish never decides who has a hostname.
 */
export async function buildRoutes(
  docker: RoutingDocker,
  wish: RoutingWish & { domain: string },
): Promise<{ file: RoutesFile; routes: RoutingState["routes"] }> {
  const file: RoutesFile = { mappings: {} };
  const routes: RoutingState["routes"] = [];
  const networks = await docker.listNetworks();
  const claims = new Map<string, number>();
  for (const route of wish.routes) claims.set(route.name, (claims.get(route.name) ?? 0) + 1);
  for (const route of wish.routes) {
    const leave = (reason: NonNullable<RoutingState["routes"][number]["reason"]>) => {
      routes.push({ name: route.name, live: false, reason });
    };
    if (claims.get(route.name) !== 1) {
      leave("name-twice");
      continue;
    }
    // A name the panel never makes is not looked up: its backend would not
    // match BACKEND, so the route is left out like any other bad one.
    if (!isRoutableServer(route.server)) {
      leave("not-a-server");
      continue;
    }
    const containerName = serverContainerName(route.server);
    const container = await docker.inspectContainer(containerName);
    if (!container) {
      leave("no-container");
      continue;
    }
    if (!isServerContainer(container.labels)) {
      leave("not-a-server");
      continue;
    }
    if (
      container.labels["aethera.project"] !== route.server.projectKey ||
      container.labels["aethera.identifier"] !== route.server.identifier
    ) {
      leave("other-server");
      continue;
    }
    const netName = routeNetworkName(route.server.projectKey);
    const net = networks.find((one) => one.name === netName);
    if (
      !container.networks[netName] ||
      !net ||
      net.labels["aethera.type"] !== "route-net" ||
      net.labels["aethera.project"] !== route.server.projectKey
    ) {
      leave("not-on-network");
      continue;
    }
    const port = serverPort(container.env);
    if (port === null) {
      leave("no-port");
      continue;
    }
    file.mappings[routeHostname(route.name, wish.domain)] = {
      backend: `${containerName}:${port}`,
      "proxy-protocol": PROXY_KINDS.has(container.labels[ROUTE_PROXY_LABEL] ?? ""),
    };
    routes.push({ name: route.name, live: true });
  }
  return { file, routes };
}

/** Null when the text is a routes file the router may read; else why not. */
export function checkRoutesFile(text: string, domain: string): string | null {
  if (Buffer.byteLength(text, "utf-8") > ROUTES_FILE_MAX_BYTES) return "The routes file is too large";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "The routes file is not JSON";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "The routes file is not an object";
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "mappings") return "The routes file holds more than mappings";
  const mappings = (parsed as { mappings: unknown }).mappings;
  if (typeof mappings !== "object" || mappings === null || Array.isArray(mappings)) return "The mappings are not an object";
  const entries = Object.entries(mappings as Record<string, unknown>);
  if (entries.length > ROUTES_MAX) return `More than ${ROUTES_MAX} routes`;
  const suffix = `.${domain}`;
  for (const [host, value] of entries) {
    if (!host.endsWith(suffix) || !ROUTE_NAME.test(host.slice(0, -suffix.length))) {
      return `${host} is not a host of ${domain}`;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) return `${host} is not a route`;
    const route = value as Record<string, unknown>;
    const fields = Object.keys(route).sort().join(",");
    if (fields !== "backend,proxy-protocol") return `${host} has other fields than backend and proxy-protocol`;
    if (typeof route["proxy-protocol"] !== "boolean") return `${host}: proxy-protocol is not a boolean`;
    if (!isBackend(route.backend)) return `${host}: the backend is not a server's container and a port`;
  }
  return null;
}

async function entryKind(target: string): Promise<"missing" | "folder" | "file" | "other"> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) return "other";
    return info.isDirectory() ? "folder" : info.isFile() ? "file" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

/** Whether anything stands where the routes file belongs. */
export async function hasRoutesFile(dataDir: string): Promise<boolean> {
  return (await entryKind(path.join(routerDir(dataDir), "routes", "routes.json"))) !== "missing";
}

/**
 * Gives the router's folder or file the mode the router needs, on a handle
 * opened without following a link (and without waiting on a pipe); true when
 * it had another. A mode the umask cut, or one an earlier write left, would
 * keep the router from its file, and the only sign would be a router that
 * keeps restarting. Windows has no such modes.
 */
async function keepMode(target: string, mode: number, kind: "folder" | "file"): Promise<boolean> {
  if (process.platform === "win32") return false;
  const notPlain = () => new HostError("REFUSED", `${target} is not a plain ${kind}`);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (kind === "folder" ? constants.O_DIRECTORY : 0);
  let handle;
  try {
    handle = await open(target, flags);
  } catch (err) {
    // A link (or a non-folder) put there since it was looked at.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw notPlain();
    throw err;
  }
  try {
    const info = await handle.stat();
    if (kind === "folder" ? !info.isDirectory() : !info.isFile()) throw notPlain();
    if ((info.mode & 0o7777) === mode) return false;
    await handle.chmod(mode);
    return true;
  } finally {
    await handle.close();
  }
}

/**
 * Writes the file where the router reads it. Never through a link: each part
 * of the path is looked at first, and only a plain folder or file, or nothing,
 * is accepted. The folder is 0755 and the file 0644, whatever the umask. True
 * when the router must read the file again: its bytes or a mode changed.
 */
export async function writeRoutesFile(dataDir: string, text: string): Promise<boolean> {
  const root = routerDir(dataDir);
  const folder = path.join(root, "routes");
  const file = path.join(folder, "routes.json");
  for (const part of [root, folder]) {
    const kind = await entryKind(part);
    if (kind !== "missing" && kind !== "folder") throw new HostError("REFUSED", `${part} is not a plain folder`);
  }
  const kind = await entryKind(file);
  if (kind !== "missing" && kind !== "file") throw new HostError("REFUSED", `${file} is not a plain file`);
  // The folder first: a file written in it is then one the router can reach.
  await mkdir(folder, { recursive: true, mode: FOLDER_MODE });
  const folderChanged = await keepMode(folder, FOLDER_MODE, "folder");
  if (kind === "file") {
    const before = await readFile(file, "utf-8");
    if (before === text) return (await keepMode(file, FILE_MODE, "file")) || folderChanged;
  }
  await writeWhole(folder, "routes.json", text, { dir: FOLDER_MODE, file: FILE_MODE });
  return true;
}
