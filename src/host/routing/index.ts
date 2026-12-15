import { lstat } from "node:fs/promises";
import path from "node:path";
import { HostError, isHostError } from "../errors";
import { isServerContainer } from "../guard";
import type { LocalHostDeps } from "../local/deps";
import { removeInside } from "../local/contained-file";
import { writeWhole } from "../local/write-whole";
import { assertServerRef } from "../paths";
import { ORDER_MAX_CHARS } from "../protocol/messages";
import { ROUTE_PROXY_LABEL, ROUTER_NAME, ROUTER_NET, ROUTES_MAX, parseRoutingSubnet, type RoutingRange } from "../rules/routing";
import type { HostRouting, ProxyKind, RoutingState, RoutingWish, ServerRef } from "../types";
import { createRoutingDocker, type RoutingDocker } from "./docker";
import {
  cleanUpProjectNetworks,
  ensureProjectNetwork,
  ensureRouterNetwork,
  projectNetworks,
  routerAddressOn,
} from "./networks";
import { turnProxyOff, writeProxySetup } from "./proxy-setup";
import {
  assertDockerForRouting,
  attachRouter,
  ensureRouter,
  readRouter,
  recreateRouter,
  reloadRouter,
  removeRouter,
  routerImage,
  type RouterRun,
  type RouterSetup,
} from "./router";
import {
  buildRoutes,
  checkRoutesFile,
  hasRoutesFile,
  isCloudnetRoute,
  keepRouterFolder,
  NO_ROUTES,
  openPlain,
  readUpTo,
  routerDir,
  writeRoutesFile,
} from "./routes-file";

/**
 * Hostname routing on the machine this program runs on: the router, the
 * project networks, the routes file and the kept wish (`wish.json`), so that
 * routing goes on after a reboot without the panel.
 */
export interface LocalRouting extends HostRouting {
  /**
   * Loads the kept wish; with a domain, follows Docker's events, makes the
   * router if it is missing (never recreates it) and refreshes the file. A
   * host without a domain opens no event stream: apply opens one when a
   * domain is set, and closes it when the domain goes.
   */
  start(): Promise<void>;
  /** Stops following Docker's events in this process. */
  stop(): void;
  /** The domain of the kept wish. */
  domain(): Promise<string | null>;
  /** apply's steps with the kept wish, without rewriting wish.json. */
  refresh(): Promise<void>;
  /**
   * Makes a routed server's container: the project's network (and the router
   * on it), the PROXY switch in the server's folder, then `create`, all under
   * the routing lock. `create` must not call into routing: the lock is held.
   */
  deployRouted<T>(
    server: ServerRef,
    setup: { proxy: ProxyKind | "none"; proxyOff?: ProxyKind },
    create: (network: string) => Promise<T>,
  ): Promise<T>;
  /** Writes the PROXY switch of the container's label (`aethera.route.proxy`) into its server's folder again. */
  beforeStart(labels: Record<string, string>): Promise<void>;
}

export const ROUTING_OFF_TEXT = "Routing is off on this host";
/** The guard's word for it too: a node's runner refuses such a wish before it comes here. */
export const NAME_TWICE_TEXT = "A route name twice";

const WISH_FILE = "wish.json";
/** An order is base64 of its JSON: no wish one carries is larger, nor one of the panel's own machine. */
const WISH_FILE_MAX_BYTES = ORDER_MAX_CHARS;
const REFRESH_GAP_MS = 1000;
const PROXY_KINDS: readonly string[] = ["paper", "fabric", "neoforge"];
const UNSAFE = "routing writes nothing through it and starts no router";

/** What the routing of a data folder remembers between calls. */
interface Memory {
  /** Whether `wish` was read from disk or set by an apply. */
  loaded: boolean;
  wish: RoutingWish | null;
  /** The routes as built at the last write of the file. */
  routes: RoutingState["routes"];
  /** A failed check of the built file, or a router folder that is not a plain one. */
  detail: string | null;
  /** The router's last start failed because 25565 is taken. */
  waitingPort: boolean;
  /**
   * A running router may not have read the routes file as it is: after a
   * write until the router was told (a failure in between leaves it owed),
   * and at the start of a process, which cannot know what the one before it
   * got done.
   */
  unread: boolean;
}

/** Docker's events, followed once per process while routing has a domain. */
interface Following {
  stop: () => void;
  /** The one refresh to come; at most one a second. */
  timer: ReturnType<typeof setTimeout> | null;
  lastRefresh: number;
}

/**
 * One routing lock per process, one memory per data folder, and one stream
 * of Docker's events. Next.js can bundle the host code into several server
 * chunks, each building a host of its own: on globalThis they still share
 * them, so no two of them write the file or make a network at the same time,
 * none follows an older wish, and no event is followed twice.
 */
const shared = globalThis as typeof globalThis & {
  __aetheraRoutingLock?: Promise<void>;
  __aetheraRoutingMemory?: Map<string, Memory>;
  __aetheraRoutingEvents?: Following | null;
};

function locked<T>(work: () => Promise<T>): Promise<T> {
  const result = (shared.__aetheraRoutingLock ?? Promise.resolve()).then(work);
  shared.__aetheraRoutingLock = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function memoryOf(dataDir: string): Memory {
  const memories = (shared.__aetheraRoutingMemory ??= new Map());
  let memory = memories.get(dataDir);
  if (!memory) {
    memory = { loaded: false, wish: null, routes: [], detail: null, waitingPort: false, unread: true };
    memories.set(dataDir, memory);
  }
  return memory;
}

async function kindOf(target: string): Promise<"missing" | "folder" | "file" | "other"> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) return "other";
    return info.isDirectory() ? "folder" : info.isFile() ? "file" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

/** Why nothing may be written in the router's folder (a link, or a non-folder where a folder belongs); null when all is plain. */
async function folderProblem(dataDir: string): Promise<string | null> {
  const root = routerDir(dataDir);
  const parts: [string, "folder" | "file"][] = [
    [root, "folder"],
    [path.join(root, "routes"), "folder"],
    [path.join(root, "routes", "routes.json"), "file"],
    [path.join(root, WISH_FILE), "file"],
  ];
  for (const [part, wanted] of parts) {
    const kind = await kindOf(part);
    if (kind !== "missing" && kind !== wanted) return `${part} is not a plain ${wanted}: ${UNSAFE}`;
  }
  return null;
}

function isWish(value: unknown): value is RoutingWish {
  if (typeof value !== "object" || value === null) return false;
  const wish = value as { domain?: unknown; routes?: unknown; cloudnet?: unknown };
  if (wish.domain !== null && typeof wish.domain !== "string") return false;
  if (wish.cloudnet !== undefined && !isCloudnetRoute(wish.cloudnet)) return false;
  if (!Array.isArray(wish.routes)) return false;
  return wish.routes.every((route: { name?: unknown; server?: Record<string, unknown> } | null) => {
    const server = route?.server;
    return (
      typeof route?.name === "string" &&
      typeof server === "object" &&
      server !== null &&
      typeof server.id === "string" &&
      typeof server.projectKey === "string" &&
      typeof server.identifier === "string"
    );
  });
}

/**
 * The kept wish on disk; null when there is none, it does not parse, it is not
 * a plain file in a plain folder, it is not the host user's own file of one
 * name (as the routes file), or it holds more routes than a wish can.
 */
async function readKeptWish(dataDir: string): Promise<RoutingWish | null> {
  const root = routerDir(dataDir);
  const file = path.join(root, WISH_FILE);
  if ((await kindOf(root)) !== "folder" || (await kindOf(file)) !== "file") return null;
  try {
    // On a handle that follows no link and waits on no pipe (one put there since the look), and no more than a wish can be.
    const { handle, info } = await openPlain(file, "file");
    let bytes: Buffer | null;
    try {
      // Another user's file, or one with another name too (a hard link), is not what this host kept.
      if (process.platform !== "win32" && (info.uid !== process.getuid!() || info.nlink !== 1)) return null;
      bytes = await readUpTo(handle, WISH_FILE_MAX_BYTES);
    } finally {
      await handle.close();
    }
    if (bytes === null) return null;
    const wish: unknown = JSON.parse(bytes.toString("utf-8"));
    return isWish(wish) && wish.routes.length <= ROUTES_MAX ? wish : null;
  } catch {
    return null;
  }
}

function routingRange(): RoutingRange {
  try {
    return parseRoutingSubnet(process.env.AETHERA_ROUTING_SUBNET);
  } catch (err) {
    throw new HostError("REFUSED", (err as Error).message);
  }
}

function stateOf(memory: Memory, run: RouterRun, networks: number): RoutingState {
  return {
    // A router whose start found 25565 taken stays created, never started.
    router: run.router === "stopped" && memory.waitingPort ? "waiting-port" : run.router,
    current: run.current,
    startedAt: run.startedAt,
    detail: memory.detail ?? run.detail,
    routes: [...memory.routes],
    networks,
  };
}

function offState(memory: Memory, networks: number): RoutingState {
  return { router: "off", current: true, startedAt: null, detail: memory.detail, routes: [], networks };
}

/**
 * Refuses (REFUSED) a wish that names a route twice: the later one would take
 * the earlier one's hostname. And one whose route to CloudNet is not one:
 * no guard stands before the panel's own machine.
 */
function assertNamesOnce(wish: RoutingWish): void {
  const names = new Set<string>();
  if (wish.cloudnet !== undefined && !isCloudnetRoute(wish.cloudnet)) throw new HostError("REFUSED", "Not a route to CloudNet");
  for (const route of [...wish.routes, ...(wish.cloudnet ? [wish.cloudnet] : [])]) {
    if (names.has(route.name)) throw new HostError("REFUSED", NAME_TWICE_TEXT);
    names.add(route.name);
  }
}

export function createLocalRouting(
  deps: LocalHostDeps,
  options: { hostId: string; docker?: RoutingDocker },
): LocalRouting {
  const routingDocker = async (): Promise<RoutingDocker> =>
    options.docker ?? createRoutingDocker(await deps.docker.getDockerClient());
  const routerSetup = (dataDir: string): RouterSetup => ({ dataDir, hostId: options.hostId, image: routerImage() });
  const countNetworks = async (docker: RoutingDocker) => (await projectNetworks(docker)).length;

  async function keptWish(dataDir: string): Promise<RoutingWish | null> {
    const memory = memoryOf(dataDir);
    if (!memory.loaded) {
      const wish = await readKeptWish(dataDir);
      // An apply in the meantime has the newer wish.
      if (!memory.loaded) {
        memory.wish = wish;
        memory.loaded = true;
      }
    }
    return memory.wish;
  }

  /** Router, networks and routes/ gone; the kept wish stays. */
  async function turnOff(docker: RoutingDocker, dataDir: string, problem: string | null): Promise<RoutingState> {
    const memory = memoryOf(dataDir);
    await removeRouter(docker, { dataDir, hostId: options.hostId });
    await cleanUpProjectNetworks(docker);
    const own = (await docker.listNetworks()).find((network) => network.name === ROUTER_NET);
    if (own?.labels["aethera.type"] === "router-net") await docker.removeNetwork(ROUTER_NET);
    if (problem === null) {
      // The folder the host's own first; then routes/ goes through handles, and nothing behind a link inside it.
      await keepRouterFolder(dataDir);
      await removeInside(routerDir(dataDir), ["routes"]);
    }
    memory.routes = [];
    memory.detail = problem;
    memory.waitingPort = false;
    return offState(memory, await countNetworks(docker));
  }

  /** The steps of an apply after the wish is kept: under the lock. */
  async function follow(
    docker: RoutingDocker,
    dataDir: string,
    wish: RoutingWish,
    problem: string | null,
  ): Promise<RoutingState> {
    if (wish.domain === null) return turnOff(docker, dataDir, problem);
    const memory = memoryOf(dataDir);
    const setup = routerSetup(dataDir);
    const refused = async (why: string) => {
      memory.detail = why;
      return stateOf(memory, await readRouter(docker, setup), await countNetworks(docker));
    };
    if (problem !== null) return refused(problem);

    await ensureRouterNetwork(docker);
    const bridge = wish.cloudnet ? await docker.bridgeGateway() : null;
    const { file, routes } = await buildRoutes(docker, { ...wish, domain: wish.domain }, bridge);
    const built = JSON.stringify(file);
    const failed = checkRoutesFile(built, wish.domain, bridge);
    // A file that fails its check is not written: the one there stays, and a
    // router that has none yet gets one without routes, not a missing file.
    const text = failed === null ? built : (await hasRoutesFile(dataDir)) ? null : NO_ROUTES;
    let changed = false;
    if (text !== null) {
      try {
        changed = await writeRoutesFile(dataDir, text);
      } catch (err) {
        if (isHostError(err) && err.code === "REFUSED") return refused(`${err.message}: ${UNSAFE}`);
        throw err;
      }
      if (failed === null) memory.routes = routes;
    }
    if (changed) memory.unread = true;
    memory.detail = failed;

    // A router that starts now (made, replaced or started) reads the file then; the one that ran before is told to read it again.
    const before = await docker.inspectContainer(ROUTER_NAME);
    const run = await ensureRouter(docker, setup);
    memory.waitingPort = run.router === "waiting-port";
    for (const network of await projectNetworks(docker)) {
      await attachRouter(docker, setup, network.name, network.router);
    }
    if (memory.unread && before?.running) await reloadRouter(docker, setup, before.id);
    memory.unread = false;
    await cleanUpProjectNetworks(docker);
    return stateOf(memory, run, await countNetworks(docker));
  }

  function refresh(): Promise<void> {
    return locked(async () => {
      const dataDir = deps.storage.getDataDir();
      const wish = await keptWish(dataDir);
      if (!wish) return;
      const docker = await routingDocker();
      if (wish.domain !== null) await assertDockerForRouting(docker);
      await follow(docker, dataDir, wish, await folderProblem(dataDir));
    });
  }

  /** One refresh soon, at most once a second. */
  function refreshSoon(following: Following): void {
    if (following.timer) return;
    following.timer = setTimeout(
      () => {
        following.timer = null;
        following.lastRefresh = Date.now();
        refresh().catch((err) => console.error("[routing] Refresh after Docker's events failed:", err));
      },
      Math.max(0, following.lastRefresh + REFRESH_GAP_MS - Date.now()),
    );
  }

  /**
   * Follows Docker's events, unless this process does already: a server's
   * container that came or went, and each time the stream is open (the first
   * time, and again after a Docker restart, as what came meanwhile gave no
   * event), bring one refresh.
   */
  function listen(docker: RoutingDocker): void {
    if (shared.__aetheraRoutingEvents) return;
    const following: Following = { stop: () => {}, timer: null, lastRefresh: 0 };
    shared.__aetheraRoutingEvents = following;
    following.stop = docker.events(
      (e) => {
        if (e.labels["aethera.type"] === "minecraft") refreshSoon(following);
      },
      () => refreshSoon(following),
    );
  }

  function unlisten(): void {
    const following = shared.__aetheraRoutingEvents;
    if (!following) return;
    shared.__aetheraRoutingEvents = null;
    following.stop();
    if (following.timer) clearTimeout(following.timer);
    following.timer = null;
  }

  return {
    apply(wish) {
      return locked(async () => {
        // A name twice: refused before Docker is asked.
        assertNamesOnce(wish);
        const dataDir = deps.storage.getDataDir();
        const docker = await routingDocker();
        // Refused before anything changes: the kept wish stays the one before.
        if (wish.domain !== null) {
          routerSetup(dataDir);
          routingRange();
          await assertDockerForRouting(docker);
        }
        const problem = await folderProblem(dataDir);
        if (problem === null) {
          // .aethera-router the host's own before anything is written in it.
          await keepRouterFolder(dataDir);
          await writeWhole(routerDir(dataDir), WISH_FILE, JSON.stringify(wish), { dir: 0o755, file: 0o600 });
        }
        const memory = memoryOf(dataDir);
        memory.wish = wish;
        memory.loaded = true;
        // Docker's events while there is a domain, and only then.
        if (wish.domain !== null) listen(docker);
        else unlisten();
        return follow(docker, dataDir, wish, problem);
      });
    },

    async status() {
      const dataDir = deps.storage.getDataDir();
      const memory = memoryOf(dataDir);
      const wish = await keptWish(dataDir);
      const docker = await routingDocker();
      if (!wish?.domain) return offState(memory, await countNetworks(docker));
      return stateOf(memory, await readRouter(docker, routerSetup(dataDir)), await countNetworks(docker));
    },

    restartRouter() {
      return locked(async () => {
        const dataDir = deps.storage.getDataDir();
        const memory = memoryOf(dataDir);
        if (!(await keptWish(dataDir))?.domain) throw new HostError("REFUSED", ROUTING_OFF_TEXT);
        const setup = routerSetup(dataDir);
        const docker = await routingDocker();
        await assertDockerForRouting(docker);
        const problem = await folderProblem(dataDir);
        if (problem !== null) {
          memory.detail = problem;
          return stateOf(memory, await readRouter(docker, setup), await countNetworks(docker));
        }
        const networks = await projectNetworks(docker);
        const run = await recreateRouter(docker, setup, networks);
        memory.waitingPort = run.router === "waiting-port";
        // The new router reads the file when it starts.
        memory.unread = false;
        return stateOf(memory, run, networks.length);
      });
    },

    async start() {
      try {
        // A host without a domain asks nothing of Docker here, and follows no events.
        if ((await keptWish(deps.storage.getDataDir()))?.domain) listen(await routingDocker());
        await refresh();
      } catch (err) {
        // The panel applies its wish when it reaches this host and says what failed then.
        console.error("[routing] Routing could not be started:", err);
      }
    },

    stop() {
      unlisten();
    },

    async domain() {
      return (await keptWish(deps.storage.getDataDir()))?.domain ?? null;
    },

    refresh,

    deployRouted(server, setup, create) {
      return locked(async () => {
        assertServerRef(server);
        if (!(await keptWish(deps.storage.getDataDir()))?.domain) throw new HostError("REFUSED", ROUTING_OFF_TEXT);
        const range = routingRange();
        const docker = await routingDocker();
        const network = await ensureProjectNetwork(docker, server.projectKey, range);
        await attachRouter(docker, { dataDir: deps.storage.getDataDir(), hostId: options.hostId }, network.name, network.router);
        const serverDir = deps.storage.getServerDataPath(server.projectKey, server.identifier);
        if (setup.proxyOff) await turnProxyOff(serverDir, setup.proxyOff);
        if (setup.proxy !== "none") await writeProxySetup(serverDir, setup.proxy, network.router);
        return create(network.name);
      });
    },

    async beforeStart(labels) {
      const kind = labels[ROUTE_PROXY_LABEL];
      if (!PROXY_KINDS.includes(kind) || !isServerContainer(labels)) return;
      const projectKey = labels["aethera.project"];
      const router = await routerAddressOn(await routingDocker(), projectKey);
      // Without its network the container cannot start anyway.
      if (router === null) return;
      await writeProxySetup(deps.storage.getServerDataPath(projectKey, labels["aethera.identifier"]), kind as ProxyKind, router);
    },
  };
}
