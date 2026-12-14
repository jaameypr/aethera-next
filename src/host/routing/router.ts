import { createHash } from "node:crypto";
import { HostError } from "../errors";
import { ROUTER_NAME, ROUTER_NET, ROUTER_PORT } from "../rules/routing";
import { saysPortInUse } from "../rules/ports";
import type { RoutingState } from "../types";
import type { RoutedContainer, RoutingDocker } from "./docker";
import { routerDir } from "./routes-file";
import { ensureRouterNetwork } from "./networks";

const DIGEST = "sha256:093d09408d7e600168b642b9e004cdb2a5fa3d2f70c6d85756d8cccfe3a49f3b";
export const ROUTER_IMAGE = `itzg/mc-router:1.57.3@${DIGEST}`;

export const DOCKER_TOO_OLD_TEXT = "Routing needs Docker 28 or newer on this host";

const CONFIG_LABEL = "aethera.router.config";
const LOG_LINES = 20;
const LOG_LINE_CHARS = 200;

/** The pinned image, or another registry's copy of it (AETHERA_ROUTER_IMAGE) with the very same digest. */
export function routerImage(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.AETHERA_ROUTER_IMAGE?.trim();
  if (!own) return ROUTER_IMAGE;
  if (!own.endsWith(`@${DIGEST}`) || own.length === DIGEST.length + 1) {
    throw new HostError("REFUSED", `AETHERA_ROUTER_IMAGE must carry the digest ${DIGEST}`);
  }
  return own;
}

export interface RouterSetup {
  dataDir: string;
  hostId: string;
  image: string;
}

export function routerCreateBody(o: RouterSetup): Record<string, unknown> {
  const body = {
    Image: o.image,
    User: "65532:65532",
    Env: ["ROUTES_CONFIG=/routes/routes.json", "CONNECTION_RATE_LIMIT=200"],
    Labels: { "aethera.type": "router", "aethera.host": o.hostId } as Record<string, string>,
    ExposedPorts: { [`${ROUTER_PORT}/tcp`]: {} },
    HostConfig: {
      Binds: [`${routerDir(o.dataDir)}/routes:/routes:ro`],
      PortBindings: { [`${ROUTER_PORT}/tcp`]: [{ HostIp: "", HostPort: String(ROUTER_PORT) }] },
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      PidsLimit: 256,
      Memory: 67108864,
      MemorySwap: 67108864,
      RestartPolicy: { Name: "unless-stopped" },
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
      NetworkMode: ROUTER_NET,
      // No search domain of the host's: a stopped server's name is never tried as a LAN or cloud name.
      DnsSearch: ["."],
    },
    NetworkingConfig: { EndpointsConfig: { [ROUTER_NET]: { GwPriority: 1 } } },
  };
  const { Image: _image, ...settings } = body;
  void _image;
  body.Labels[CONFIG_LABEL] = createHash("sha256").update(JSON.stringify(settings)).digest("hex");
  return body;
}

export interface RouterRun {
  router: RoutingState["router"];
  current: boolean;
  startedAt: number | null;
  detail: string | null;
}

/** Docker 28 or newer: the router's network needs it to keep the default route. */
export async function assertDockerForRouting(docker: RoutingDocker): Promise<void> {
  const major = Number.parseInt(await docker.version(), 10);
  if (!Number.isFinite(major) || major < 28) throw new HostError("REFUSED", DOCKER_TOO_OLD_TEXT);
}

/** Aethera's router: its label, whichever host made it (the uninstall removes it by that label as well). */
function isAetheras(c: RoutedContainer): boolean {
  return c.labels["aethera.type"] === "router";
}

/**
 * This host's router: Aethera's, made by this host (its `aethera.host`).
 * Aethera's router of another host id is what an earlier enrolment or setup
 * of this machine left behind, and it may read another data folder's routes:
 * it is taken over on purpose. It is never told to reload nor put on a
 * network; the next ensure replaces it with this host's own, a restart does
 * too, and turning routing off removes it. A machine has one Docker, one port
 * 25565 and one router name: its routing is its current host's.
 */
function isOurs(c: RoutedContainer, hostId: string): boolean {
  return isAetheras(c) && c.labels["aethera.host"] === hostId;
}

function configOf(o: RouterSetup): string {
  return (routerCreateBody(o).Labels as Record<string, string>)[CONFIG_LABEL];
}

/**
 * A log line as a page may show it: tabs and line breaks a space, other
 * control and format characters (ANSI, bidi) a "?", as parseRoutingState
 * does for a node's. The router logs what clients send.
 */
function printable(line: string): string {
  return line.replace(/[\t\n\r\v\f\u2028\u2029]/g, " ").replace(/[\p{C}]/gu, "?");
}

async function describe(c: RoutedContainer, docker: RoutingDocker, o: RouterSetup): Promise<RouterRun> {
  const current = c.image === o.image && c.labels[CONFIG_LABEL] === configOf(o);
  const started = c.startedAt ? Date.parse(c.startedAt) : NaN;
  if (c.status === "restarting") {
    const lines = (await docker.logs(ROUTER_NAME, LOG_LINES))
      .slice(-LOG_LINES)
      .map((l) => printable(l.slice(0, LOG_LINE_CHARS)));
    return { router: "restarting", current, startedAt: null, detail: lines.join("\n") };
  }
  if (c.running) {
    return { router: "running", current, startedAt: Number.isNaN(started) ? null : started, detail: null };
  }
  return { router: "stopped", current, startedAt: null, detail: null };
}

const MISSING: RouterRun = { router: "missing", current: false, startedAt: null, detail: null };
const NAME_TAKEN: RouterRun = { router: "name-taken", current: false, startedAt: null, detail: null };

/** The router as it is now; nothing is changed. */
export async function readRouter(docker: RoutingDocker, o: RouterSetup): Promise<RouterRun> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (!c) return MISSING;
  // One another enrolment left is described as it is: not current, until the next ensure replaces it.
  if (!isAetheras(c)) return NAME_TAKEN;
  return describe(c, docker, o);
}

async function startOrWait(docker: RoutingDocker): Promise<"started" | "waiting-port"> {
  try {
    await docker.start(ROUTER_NAME);
    return "started";
  } catch (err) {
    if (saysPortInUse(String((err as Error | null)?.message ?? err))) return "waiting-port";
    throw err;
  }
}

async function afterStart(docker: RoutingDocker, o: RouterSetup, outcome: "started" | "waiting-port"): Promise<RouterRun> {
  const run = await readRouter(docker, o);
  return outcome === "waiting-port" ? { ...run, router: "waiting-port" } : run;
}

/**
 * What a new router needs, got before any router is removed: its network and
 * its image. So a pull that fails leaves the router that was there.
 */
async function prepare(docker: RoutingDocker, o: RouterSetup): Promise<void> {
  await ensureRouterNetwork(docker);
  if (!(await docker.hasImage(o.image))) await docker.pull(o.image);
}

/** Prepares, removes the router that is there (if any), and makes this host's. */
async function replace(docker: RoutingDocker, o: RouterSetup, there: RoutedContainer | null): Promise<void> {
  await prepare(docker, o);
  if (there) await docker.remove(ROUTER_NAME);
  await docker.createContainer(ROUTER_NAME, routerCreateBody(o));
}

/**
 * Makes the router when it is missing and starts it when it is stopped; one
 * of this host's that is there is never recreated. One another enrolment of
 * this machine left is replaced (isOurs).
 */
export async function ensureRouter(docker: RoutingDocker, o: RouterSetup): Promise<RouterRun> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (c && !isAetheras(c)) return NAME_TAKEN;
  if (!c || !isOurs(c, o.hostId)) {
    await replace(docker, o, c);
    return afterStart(docker, o, await startOrWait(docker));
  }
  if (c.running || c.status === "restarting") return describe(c, docker, o);
  return afterStart(docker, o, await startOrWait(docker));
}

/** Removes Aethera's router and makes this host's from the pinned image, back on each project network at its address. */
export async function recreateRouter(
  docker: RoutingDocker,
  o: RouterSetup,
  networks: { name: string; router: string }[],
): Promise<RouterRun> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (c && !isAetheras(c)) return NAME_TAKEN;
  await replace(docker, o, c);
  for (const network of networks) await docker.connect(network.name, ROUTER_NAME, { ip: network.router });
  return afterStart(docker, o, await startOrWait(docker));
}

/** Removes Aethera's router: routing off on this machine leaves none, whichever host made it. */
export async function removeRouter(docker: RoutingDocker): Promise<void> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (c && isAetheras(c)) await docker.remove(ROUTER_NAME);
}

/** Tells this host's running router that reads a routes file to read it again. */
export async function reloadRouter(docker: RoutingDocker, hostId: string): Promise<boolean> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (!c || !isOurs(c, hostId) || !c.running) return false;
  if (!c.env.some((line) => line.startsWith("ROUTES_CONFIG="))) return false;
  await docker.kill(ROUTER_NAME, "HUP");
  return true;
}

/** Puts this host's router on a project network at its address, unless it is there. */
export async function attachRouter(docker: RoutingDocker, hostId: string, network: string, ip: string): Promise<void> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (!c || !isOurs(c, hostId) || network in c.networks) return;
  await docker.connect(network, ROUTER_NAME, { ip });
}
