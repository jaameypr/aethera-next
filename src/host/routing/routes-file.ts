import { constants } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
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
import type { CloudnetRoute, RoutingState, RoutingWish } from "../types";
import { isBridgeAddress, type RoutingDocker } from "./docker";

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

/** The longest route to CloudNet's proxy on this machine, in bytes. */
const LONGEST_CLOUDNET_ROUTE =
  JSON.stringify({
    [routeHostname("a".repeat(ROUTE_NAME_MAX), "a".repeat(DOMAIN_MAX))]: { backend: "192.168.100.100:65535", "proxy-protocol": false },
  }).length - 2;

/**
 * The routes file at its largest: ROUTES_MAX of the longest route, and the
 * one to CloudNet's proxy. So a file
 * built for a wish the guard takes never fails for its size: a refused file
 * is not written, and a stale one would stay live.
 */
export const ROUTES_FILE_MAX_BYTES = NO_ROUTES.length + ROUTES_MAX * (LONGEST_ROUTE + 1) + LONGEST_CLOUDNET_ROUTE;

/** What the router (user 65532) needs to read routes/routes.json, whatever the umask. */
const FOLDER_MODE = 0o755;
const FILE_MODE = 0o644;
/** Group and others: never may they write in the router's folders. */
const OTHERS_WRITE = 0o022;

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

/** The ports CloudNet's proxy can be on: none below 1024, as its install takes none. */
const CLOUDNET_PORT_MIN = 1024;

/** A route to CloudNet's proxy as the panel may ask for it. */
export function isCloudnetRoute(value: unknown): value is CloudnetRoute {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const route = value as Record<string, unknown>;
  return (
    Object.keys(route).sort().join(",") === "name,port,proxyProtocol" &&
    typeof route.name === "string" &&
    ROUTE_NAME.test(route.name) &&
    Number.isInteger(route.port) &&
    (route.port as number) >= CLOUDNET_PORT_MIN &&
    (route.port as number) <= 65535 &&
    typeof route.proxyProtocol === "boolean"
  );
}

/** Whether the text is the machine's own address on Docker's bridge, with a port CloudNet's proxy can be on. */
function isBridgeBackend(text: unknown, bridge: string | null): boolean {
  if (bridge === null || !isBridgeAddress(bridge) || typeof text !== "string" || !text.startsWith(`${bridge}:`)) return false;
  const port = text.slice(bridge.length + 1);
  return /^[1-9]\d{3,4}$/.test(port) && Number(port) >= CLOUDNET_PORT_MIN && Number(port) <= 65535;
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
 * the wish never decides who has a hostname. CloudNet's proxy comes last, at
 * `bridge`, the machine's address on Docker's bridge: no other address is
 * ever a backend.
 */
export async function buildRoutes(
  docker: RoutingDocker,
  wish: RoutingWish & { domain: string },
  bridge: string | null = null,
): Promise<{ file: RoutesFile; routes: RoutingState["routes"] }> {
  const file: RoutesFile = { mappings: {} };
  const routes: RoutingState["routes"] = [];
  const networks = await docker.listNetworks();
  const claims = new Map<string, number>();
  for (const route of wish.routes) claims.set(route.name, (claims.get(route.name) ?? 0) + 1);
  if (wish.cloudnet) claims.set(wish.cloudnet.name, (claims.get(wish.cloudnet.name) ?? 0) + 1);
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
  if (wish.cloudnet) {
    const { name, port, proxyProtocol } = wish.cloudnet;
    if (claims.get(name) !== 1) routes.push({ name, live: false, reason: "name-twice" });
    else if (bridge === null) routes.push({ name, live: false, reason: "no-bridge" });
    else {
      file.mappings[routeHostname(name, wish.domain)] = { backend: `${bridge}:${port}`, "proxy-protocol": proxyProtocol };
      routes.push({ name, live: true });
    }
  }
  return { file, routes };
}

/**
 * Null when the text is a routes file the router may read; else why not. With
 * `bridge`, one route may go to that address: CloudNet's proxy on this machine.
 */
export function checkRoutesFile(text: string, domain: string, bridge: string | null = null): string | null {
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
  const toBridge = entries.filter(([, value]) => isBridgeBackend((value as { backend?: unknown } | null)?.backend, bridge)).length;
  if (toBridge > 1) return "More than one route to this machine";
  if (entries.length - toBridge > ROUTES_MAX) return `More than ${ROUTES_MAX} routes`;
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
    if (!isBackend(route.backend) && !isBridgeBackend(route.backend, bridge)) return `${host}: the backend is not a server's container and a port`;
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
 * A folder or file opened as it is: without following a link and without
 * waiting on a pipe (Windows has no such entries to fear), and checked on the
 * handle to be a plain one of its kind. REFUSED for anything else, such as a
 * link put there since it was looked at.
 */
export async function openPlain(target: string, kind: "folder" | "file"): Promise<{ handle: FileHandle; info: Stats }> {
  const notPlain = () => new HostError("REFUSED", `${target} is not a plain ${kind}`);
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (kind === "folder" ? constants.O_DIRECTORY : 0);
  let handle: FileHandle;
  try {
    handle = await open(target, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw notPlain();
    throw err;
  }
  try {
    const info = await handle.stat();
    if (kind === "folder" ? !info.isDirectory() : !info.isFile()) throw notPlain();
    return { handle, info };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/**
 * A file's bytes from its handle (openPlain), when there are at most `max`;
 * null when there are more. Never more than `max` and a piece is held.
 */
export async function readUpTo(handle: FileHandle, max: number): Promise<Buffer | null> {
  const pieces: Buffer[] = [];
  let length = 0;
  for (;;) {
    const piece = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(piece, 0, piece.length, length);
    if (bytesRead === 0) return Buffer.concat(pieces, length);
    length += bytesRead;
    if (length > max) return null;
    pieces.push(piece.subarray(0, bytesRead));
  }
}

/** The host process's own user and group: the owner the router's folders and file must have. */
function ownUser(): { uid: number; gid: number } {
  return { uid: process.getuid!(), gid: process.getgid!() };
}

/**
 * Gives a folder of the router's the host's own user as owner and the mode
 * `want` makes of its own, on a handle (openPlain); true when it had another.
 * A mode the umask cut, or one an earlier write left, would keep the router
 * from its file, and the only sign would be a router that keeps restarting;
 * a folder another user owns (an earlier run as another user, a copy from
 * another machine) would let that user put any route in. Windows has neither.
 */
async function keepFolder(target: string, want: (mode: number) => number): Promise<boolean> {
  if (process.platform === "win32") return false;
  const { handle, info } = await openPlain(target, "folder");
  try {
    let changed = false;
    const own = ownUser();
    if (info.uid !== own.uid) {
      try {
        await handle.chown(own.uid, own.gid);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          throw new HostError("REFUSED", `${target} belongs to another user (uid ${info.uid})`);
        }
        throw err;
      }
      changed = true;
    }
    // A chown may clear set-id bits: the mode as it is now.
    const now = (changed ? (await handle.stat()).mode : info.mode) & 0o7777;
    const mode = want(now);
    if (now !== mode) {
      await handle.chmod(mode);
      changed = true;
    }
    return changed;
  } finally {
    await handle.close();
  }
}

/**
 * .aethera-router as the host's own, nobody else writing in it (its other
 * mode bits stay: the router does not read it), on a handle (keepFolder):
 * before anything is written in it or removed from it, so no other user can
 * swap what is in it meanwhile. Nothing to do while it is not there (this host
 * makes it); anything but a plain folder is refused.
 */
export async function keepRouterFolder(dataDir: string): Promise<boolean> {
  const root = routerDir(dataDir);
  if ((await entryKind(root)) === "missing") return false;
  return keepFolder(root, (mode) => mode & ~OTHERS_WRITE);
}

/**
 * The routes file there, when it may stay as it is: a plain file of the host's
 * own user with no other name (a hard link), of at most ROUTES_FILE_MAX_BYTES,
 * holding `text`; read on one handle that follows no link and waits on no
 * pipe, and its mode set to 0644 on that same handle. Null when it is to be
 * written anew (the new file replaces the name, never the old file's data or
 * mode); else whether its mode changed.
 */
async function keepFile(target: string, text: string): Promise<boolean | null> {
  const { handle, info } = await openPlain(target, "file");
  try {
    if (info.size > ROUTES_FILE_MAX_BYTES) return null;
    const posix = process.platform !== "win32";
    if (posix && (info.uid !== ownUser().uid || info.nlink !== 1)) return null;
    const bytes = await readUpTo(handle, ROUTES_FILE_MAX_BYTES);
    if (bytes === null || !bytes.equals(Buffer.from(text, "utf-8"))) return null;
    if (!posix || (info.mode & 0o7777) === FILE_MODE) return false;
    await handle.chmod(FILE_MODE);
    return true;
  } finally {
    await handle.close();
  }
}

/**
 * Writes the file where the router reads it. Never through a link: each part
 * of the path is looked at first, and only a plain folder or file, or nothing,
 * is accepted; then each is opened without following a link. The folders are
 * the host user's own and nobody else may write in them; routes/ is 0755 and
 * the file 0644, whatever the umask. True when the router must read the file
 * again: its bytes, owner or a mode changed.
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
  // The folders first: a file written in them is then one the router can reach, and only this host could have put there.
  await mkdir(folder, { recursive: true, mode: FOLDER_MODE });
  await keepRouterFolder(dataDir);
  const folderChanged = await keepFolder(folder, () => FOLDER_MODE);
  if (kind === "file") {
    const kept = await keepFile(file, text);
    if (kept !== null) return kept || folderChanged;
  }
  await writeWhole(folder, "routes.json", text, { dir: FOLDER_MODE, file: FILE_MODE });
  return true;
}
