import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../errors";
import { isServerContainer } from "../guard";
import { serverContainerName } from "../local/containers";
import { writeWhole } from "../local/write-whole";
import {
  ROUTE_NAME,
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

export const ROUTES_FILE_MAX_BYTES = 256 * 1024;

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
 * reason, and the others are written.
 */
export async function buildRoutes(
  docker: RoutingDocker,
  wish: RoutingWish & { domain: string },
): Promise<{ file: RoutesFile; routes: RoutingState["routes"] }> {
  const file: RoutesFile = { mappings: {} };
  const routes: RoutingState["routes"] = [];
  const networks = await docker.listNetworks();
  for (const route of wish.routes) {
    const leave = (reason: NonNullable<RoutingState["routes"][number]["reason"]>) => {
      routes.push({ name: route.name, live: false, reason });
    };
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

/** A routes file without routes: what a router reads when the first file built failed its check. */
export const NO_ROUTES = JSON.stringify({ mappings: {} } satisfies RoutesFile);

/** Whether anything stands where the routes file belongs. */
export async function hasRoutesFile(dataDir: string): Promise<boolean> {
  return (await entryKind(path.join(routerDir(dataDir), "routes", "routes.json"))) !== "missing";
}

/**
 * Writes the file where the router reads it. Never through a link: each part
 * of the path is looked at first, and only a plain folder or file, or nothing,
 * is accepted. True when the bytes changed.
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
  if (kind === "file") {
    const before = await readFile(file, "utf-8");
    if (before === text) return false;
  }
  await writeWhole(folder, "routes.json", text, { dir: 0o755, file: 0o644 });
  return true;
}
