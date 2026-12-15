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

/** Whose router it is: the host that made it, and the data folder it reads. */
export type RouterOwner = Pick<RouterSetup, "dataDir" | "hostId">;

/** The router's one bind: the routes folder of the data folder it serves, read-only. */
function routesBind(dataDir: string): string {
  return `${routerDir(dataDir)}/routes:/routes:ro`;
}

export function routerCreateBody(o: RouterSetup): Record<string, unknown> {
  const body = {
    Image: o.image,
    User: "65532:65532",
    Env: ["ROUTES_CONFIG=/routes/routes.json", "CONNECTION_RATE_LIMIT=200"],
    Labels: { "aethera.type": "router", "aethera.host": o.hostId } as Record<string, string>,
    ExposedPorts: { [`${ROUTER_PORT}/tcp`]: {} },
    HostConfig: {
      Binds: [routesBind(o.dataDir)],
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
 * This host's router: Aethera's, made by this host (its `aethera.host`), and
 * reading this host's data folder (its bind). Any other router of Aethera's is
 * what an earlier enrolment or setup of this machine left behind (another host
 * id, or another AETHERA_DATA_DIR), and it reads routes nobody keeps: it is
 * taken over on purpose, and said so in the log. It is never told to reload
 * nor put on a network; the next ensure replaces it with this host's own, a
 * restart does too, and turning routing off removes it. A machine has one
 * Docker, one port 25565 and one router name: its routing is its current host's.
 */
function isOurs(c: RoutedContainer, o: RouterOwner): boolean {
  return isAetheras(c) && c.labels["aethera.host"] === o.hostId && c.binds.includes(routesBind(o.dataDir));
}

/** A value of a container's for the log: quoted and cut, so no label can forge a log line. */
function shown(value: unknown): string {
  return JSON.stringify(String(value ?? "").slice(0, 200));
}

/**
 * How long after a takeover this host does not take a router over again by
 * itself. When two Aethera hosts share one Docker (the panel's own host and a
 * runner enrolled on the same machine), each finds the other's router and
 * would replace it, back and forth. The second finding, soon after the
 * first, is left alone and says why (see ensureRouter).
 */
export const TAKEOVER_COOLDOWN_MS = 10 * 60_000;

declare global {
  /** When each host last took a router over. On globalThis: the panel's routes and its own timers may each have a copy of this module. */
  var aetheraRouterTakeovers: Map<string, number> | undefined;
}

const takeovers = () => (globalThis.aetheraRouterTakeovers ??= new Map());

function takeoverKey(o: RouterOwner): string {
  return `${o.hostId}\n${o.dataDir}`;
}

/** Forgets the takeovers this process made (for tests). */
export function forgetTakeovers(): void {
  takeovers().clear();
}

/** The detail of a router that another host holds and this one leaves be. */
function otherHostsText(there: RoutedContainer): string {
  return (
    `The router on this machine belongs to another Aethera host (${shown(there.labels["aethera.host"])}) that shares this Docker: ` +
    "this host took it over a moment ago and does not take it back, so the two do not replace each other's router back and forth. " +
    "Set AETHERA_LOCAL_HOST=off on the panel, or uninstall that runner, so that one host routes on this machine."
  );
}

/** The log line of a takeover: which host's router (and which folder it read) gives way to which. */
function takeOver(there: RoutedContainer, o: RouterOwner, what: string): void {
  console.warn(
    `[routing] ${what} the router of host ${shown(there.labels["aethera.host"])} (reading ${shown(there.binds.join(", "))})` +
      ` that another enrolment or setup of this machine left: this host is ${shown(o.hostId)} (reading ${shown(routesBind(o.dataDir))})`,
  );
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

/** Starts the router by the id it was checked or made under. */
async function startOrWait(docker: RoutingDocker, id: string): Promise<"started" | "waiting-port"> {
  try {
    await docker.start(id);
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

/**
 * Prepares, removes the router that is there (if any, by the id it was checked
 * under), and makes this host's; returns the new router's id. Should another
 * container have taken the name meanwhile, the make fails and nothing of it is touched.
 */
async function replace(docker: RoutingDocker, o: RouterSetup, there: RoutedContainer | null): Promise<string> {
  await prepare(docker, o);
  if (there) {
    if (!isOurs(there, o)) takeOver(there, o, "Replacing");
    await docker.remove(there.id);
  }
  return docker.createContainer(ROUTER_NAME, routerCreateBody(o));
}

/**
 * Makes the router when it is missing and starts it when it is stopped; one
 * of this host's that is there is never recreated. One another enrolment of
 * this machine left is replaced (isOurs).
 */
export async function ensureRouter(docker: RoutingDocker, o: RouterSetup): Promise<RouterRun> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (c && !isAetheras(c)) return NAME_TAKEN;
  if (c && !isOurs(c, o)) {
    const last = takeovers().get(takeoverKey(o));
    // A router of another host, soon after this host took one over: that host took it back. Left alone.
    if (last !== undefined && Date.now() - last < TAKEOVER_COOLDOWN_MS) {
      return { ...(await describe(c, docker, o)), current: false, detail: otherHostsText(c) };
    }
  }
  if (!c || !isOurs(c, o)) {
    const id = await replace(docker, o, c);
    // Once it went through: one that failed (no image to be had) is tried again.
    if (c) takeovers().set(takeoverKey(o), Date.now());
    return afterStart(docker, o, await startOrWait(docker, id));
  }
  if (c.running || c.status === "restarting") return describe(c, docker, o);
  return afterStart(docker, o, await startOrWait(docker, c.id));
}

/** Removes Aethera's router and makes this host's from the pinned image, back on each project network at its address. */
export async function recreateRouter(
  docker: RoutingDocker,
  o: RouterSetup,
  networks: { name: string; router: string }[],
): Promise<RouterRun> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (c && !isAetheras(c)) return NAME_TAKEN;
  const id = await replace(docker, o, c);
  for (const network of networks) await docker.connect(network.name, id, { ip: network.router });
  return afterStart(docker, o, await startOrWait(docker, id));
}

/** Removes Aethera's router: routing off on this machine leaves none, whichever host made it. */
export async function removeRouter(docker: RoutingDocker, o: RouterOwner): Promise<void> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (!c || !isAetheras(c)) return;
  if (!isOurs(c, o)) takeOver(c, o, "Removing");
  await docker.remove(c.id);
}

/**
 * Tells this host's running router that reads a routes file to read it again,
 * by its id; with `onlyId`, only when it is still that container (one made
 * since read the file at its start).
 */
export async function reloadRouter(docker: RoutingDocker, o: RouterOwner, onlyId?: string): Promise<boolean> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (!c || !isOurs(c, o) || !c.running) return false;
  if (onlyId !== undefined && c.id !== onlyId) return false;
  if (!c.env.some((line) => line.startsWith("ROUTES_CONFIG="))) return false;
  await docker.kill(c.id, "HUP");
  return true;
}

/** Puts this host's router on a project network at its address, by its id, unless it is there. */
export async function attachRouter(docker: RoutingDocker, o: RouterOwner, network: string, ip: string): Promise<void> {
  const c = await docker.inspectContainer(ROUTER_NAME);
  if (!c || !isOurs(c, o) || network in c.networks) return;
  await docker.connect(network, c.id, { ip });
}
