import { sanitizeConsoleLine } from "./console-text";
import type {
  NetworkPlayerState,
  NetworkServiceState,
  NetworkTaskState,
  ServiceKind,
  ServicePhase,
} from "./state-types";

/**
 * What CloudNet says of a network (#58), made into the panel's own shape.
 * CloudNet is a release candidate and its answers hold what plugins and
 * players wrote, so they are read tolerantly and taken for nothing: a field
 * that is missing or odd costs that one value, an entry that cannot be named
 * costs that entry, and only an answer without its list is none at all
 * (null). Counts and lengths are capped, and every text is plain.
 *
 * Only the fields named here leave this file. A task's or a service's
 * configuration also holds environment variables, Java options and addresses
 * of downloads, where passwords may be, and a player's entry their IP
 * address: none of these is read.
 *
 * Field names as CloudNet 4.0.0-RC17 and module-rest 0.5.1 write them. Pure.
 */

export const SERVICES_MAX = 1000;
export const TASKS_MAX = 500;
export const CLUSTER_NODES_MAX = 64;
export const PLAYERS_MAX = 500;
const GROUPS_MAX = 32;
const PLAYER_NAME_MAX = 64;
const MOTD_MAX = 256;
const PLAYER_COUNT_MAX = 1_000_000;

/** A name of CloudNet's (a task, a service, a group, a node), by its own pattern. */
const NAME = /^[A-Za-z0-9._*-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The software that takes players in, by CloudNet's names for it. */
const PROXIES = new Set(["BUNGEECORD", "VELOCITY", "WATERDOG_PE"]);
/** What a round that runs is named by in State, Motd or Extra (CloudNet's own rule). */
const IN_ROUND = /ingame|running|playing/i;

type Obj = Record<string, unknown>;

/** The value as an object; an empty one for anything else, so that a missing field is simply undefined. */
function obj(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

/** The list `name` of an answer, its first `max` entries; null when there is none. */
function listOf(answer: unknown, name: string, max: number): unknown[] | null {
  const list = obj(answer)[name];
  return Array.isArray(list) ? list.slice(0, max) : null;
}

function nameOf(value: unknown): string | null {
  return typeof value === "string" && NAME.test(value) ? value : null;
}

function uuidOf(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
}

/** A whole number from `min` to `max`; null for anything else. */
function whole(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** A moment after 1970, in milliseconds; CloudNet's -1 stands for none. */
function moment(value: unknown): number | null {
  return whole(value, 1, 8_640_000_000_000_000);
}

/** A text as one plain line of at most `max` characters, without Minecraft's colour codes; null for a blank one. */
function plain(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const line = sanitizeConsoleLine(value.slice(0, 8 * max).replace(/\s+/g, " "))
    .replace(/§[0-9a-z]?/gi, "")
    .trim();
  return line.slice(0, max).replace(/[\ud800-\udbff]$/, "") || null;
}

/** A service's name from CloudNet's id of it: its task, the splitter and its number. */
function serviceName(id: Obj): string | null {
  const task = nameOf(id.taskName);
  const number = whole(id.taskServiceId, 0, 1_000_000_000);
  const splitter = typeof id.nameSplitter === "string" ? id.nameSplitter : "-";
  return task === null || number === null ? null : nameOf(`${task}${splitter}${number}`);
}

/** A proxy by what its environment says it is, else by its name; everything else is a server. */
function kindOf(environmentName: unknown, environment?: unknown): ServiceKind {
  const { properties, name } = obj(environment);
  const says = obj(properties);
  if (says.isJavaProxy === true || says.isPeProxy === true) return "proxy";
  const known = [environmentName, name].some((one) => typeof one === "string" && PROXIES.has(one.toUpperCase()));
  return known ? "proxy" : "server";
}

const kindOfService = (id: Obj): ServiceKind => kindOf(id.environmentName, id.environment);

/** Whether CloudNet says a moment or a process id that stands for one (above 0); null when it says nothing one can read. */
function stands(value: unknown): boolean | null {
  return Number.isSafeInteger(value) ? (value as number) > 0 : null;
}

/** Whether CloudNet keeps the service when it stops; static is the stand-in where it does not say. */
function isKept(configuration: Obj): boolean {
  const { autoDeleteOnStop, staticService } = configuration;
  return typeof autoDeleteOnStop === "boolean" ? !autoDeleteOnStop : staticService === true;
}

/**
 * A service's phase, as CloudNet 4.0.0-RC17 was seen to say it:
 *
 *   - It never says STOPPED. A service it keeps goes back to PREPARED, like
 *     one that was made and is about to start: that one is stopped if it has
 *     no process and is not connected. One that was never started looks the
 *     same. A missing pid says neither.
 *   - What a service said last (`properties`) stays in the answer when it
 *     stops and when it starts again. So it is online only with a process
 *     and a connection as well, never by `Online` alone.
 *   - A service that ends closes its connection first, then saves, which may
 *     take a minute, and is RUNNING until its process is gone. One that
 *     starts has no pid before it is connected, so a pid without a
 *     connection is one that ends. A process that is gone before its
 *     connection has no pid either: then `Online` tells, where CloudNet
 *     makes the service new each time, as it was said in this run.
 *   - Without the Bridge module nobody says a pid or `Online`: it runs once
 *     it is connected, and rounds are not known.
 *
 * Only a server has rounds: a proxy's Motd is free text for everyone.
 */
function phaseOf(service: Obj, kind: ServiceKind, bridge: boolean): ServicePhase {
  const { lifeCycle } = service;
  const connected = stands(service.connectedTime);
  const process = stands(obj(service.processSnapshot).pid);
  if (lifeCycle === "PREPARED") {
    return isKept(obj(service.configuration)) && process === false && connected !== true ? "stopped" : "starting";
  }
  // One this panel does not know counts by the connection.
  if (lifeCycle !== "RUNNING" && (lifeCycle === "STOPPED" || connected !== true)) return "stopped";
  const says = obj(service.properties);
  if (connected === false) {
    return process === true || (says.Online === true && !isKept(obj(service.configuration))) ? "stopping" : "starting";
  }
  if (!bridge) return "running";
  if (says.Online !== true || process === false) return "starting";
  const round = [says.State, says.Motd, says.Extra].some((text) => typeof text === "string" && IN_ROUND.test(text));
  return round && kind === "server" ? "inRound" : "running";
}

/** The share of the machine's CPU the service uses: CloudNet says it as a part of 1, and -1 for not known. */
function cpuOf(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(Math.min(value, 1) * 1000) / 10;
}

function memoryOf(process: Obj): NetworkServiceState["memory"] {
  const usedBytes = whole(process.heapUsageMemory, 0, Number.MAX_SAFE_INTEGER);
  const maxBytes = whole(process.maxHeapMemory, 1, Number.MAX_SAFE_INTEGER);
  return usedBytes === null || maxBytes === null ? null : { usedBytes, maxBytes };
}

/** Whether any service of the answer says what only the Bridge module's plugin says. */
export function bridgeSpeaks(answer: unknown): boolean {
  return (listOf(answer, "services", SERVICES_MAX) ?? []).some((one) => "Online" in obj(obj(one).properties));
}

/** A service as CloudNet says it: the panel's id of its node is for the reader to add. */
export type SaidService = Omit<NetworkServiceState, "nodeId">;

/** GET /api/v3/service: the services of the whole cluster, by name. */
export function parseServices(answer: unknown, bridge: boolean): SaidService[] | null {
  const list = listOf(answer, "services", SERVICES_MAX);
  if (!list) return null;
  const found = new Map<string, SaidService>();
  for (const one of list) {
    const service = obj(one);
    const configuration = obj(service.configuration);
    const id = obj(configuration.serviceId);
    const name = serviceName(id);
    const uniqueId = uuidOf(id.uniqueId);
    if (name === null || uniqueId === null || service.lifeCycle === "DELETED") continue;
    const kind = kindOfService(id);
    const says = obj(service.properties);
    const phase = phaseOf(service, kind, bridge);
    // What it said before it stopped is still in the answer.
    const speaks = bridge && (phase === "running" || phase === "inRound");
    const process = phase === "stopped" ? {} : obj(service.processSnapshot);
    found.set(name, {
      name,
      task: nameOf(id.taskName) ?? name,
      uniqueId,
      kind,
      static: configuration.staticService === true,
      cloudnetNode: nameOf(id.nodeUniqueId) ?? "",
      phase,
      players: speaks ? whole(says["Online-Count"], 0, PLAYER_COUNT_MAX) : null,
      maxPlayers: speaks ? whole(says["Max-Players"], 0, PLAYER_COUNT_MAX) : null,
      motd: speaks ? plain(says.Motd, MOTD_MAX) : null,
      startedAt: phase === "stopped" ? null : moment(service.connectedTime),
      cpuPercent: cpuOf(process.cpuUsage),
      memory: memoryOf(process),
      port: whole(configuration.port, 1, 65535) ?? whole(obj(service.address).port, 1, 65535),
      autoDelete: typeof configuration.autoDeleteOnStop === "boolean" ? configuration.autoDeleteOnStop : null,
    });
  }
  return [...found.values()].sort((a, b) => byName(a.name, b.name));
}

/** GET /api/v3/task: the tasks, by name. */
export function parseTasks(answer: unknown): NetworkTaskState[] | null {
  const list = listOf(answer, "tasks", TASKS_MAX);
  if (!list) return null;
  const found = new Map<string, NetworkTaskState>();
  for (const one of list) {
    const task = obj(one);
    const name = nameOf(task.name);
    if (name === null) continue;
    const groups = (listOf(task, "groups", GROUPS_MAX) ?? []).map(nameOf).filter((group) => group !== null);
    found.set(name, {
      name,
      kind: kindOf(obj(task.processConfiguration).environment),
      static: task.staticServices === true,
      minServices: whole(task.minServiceCount, 0, 1_000_000) ?? 0,
      maintenance: task.maintenance === true,
      groups: groups.sort(byName),
    });
  }
  return [...found.values()].sort((a, b) => byName(a.name, b.name));
}

/** A node of the CloudNet cluster as one of them says it. */
export interface SaidNode {
  cloudnetNode: string;
  /** null: it could not say (the node is away from the cluster). */
  draining: boolean | null;
  /** The node that answered. */
  self: boolean;
}

/** GET /api/v3/cluster: the nodes of the cluster. */
export function parseClusterNodes(answer: unknown): SaidNode[] | null {
  const list = listOf(answer, "nodes", CLUSTER_NODES_MAX);
  if (!list) return null;
  return list.flatMap((one) => {
    const node = obj(one);
    const snapshot = obj(node.nodeInfoSnapshot);
    const cloudnetNode = nameOf(obj(node.node).uniqueId) ?? nameOf(obj(snapshot.node).uniqueId);
    if (cloudnetNode === null) return [];
    const draining = typeof snapshot.drain === "boolean" ? snapshot.drain : null;
    return [{ cloudnetNode, draining, self: node.local === true }];
  });
}

/** One page of GET /api/v3/player/online, and how many entries CloudNet put on it. */
export function parsePlayers(answer: unknown): { players: NetworkPlayerState[]; entries: number } | null {
  const list = listOf(answer, "onlinePlayers", PLAYERS_MAX);
  if (!list) return null;
  const players = list.flatMap((one): NetworkPlayerState[] => {
    const player = obj(one);
    const through = obj(player.networkPlayerProxyInfo);
    const uniqueId = uuidOf(through.uniqueId);
    const name = plain(player.name, PLAYER_NAME_MAX) ?? plain(through.name, PLAYER_NAME_MAX);
    if (uniqueId === null || name === null) return [];
    // CloudNet names the service the login went through as the proxy, also
    // where there is none, and as the server until the player is on one.
    const on = (service: unknown, kind: ServiceKind) => {
      const id = obj(obj(service).serviceId);
      return kindOfService(id) === kind ? serviceName(id) : null;
    };
    return [
      {
        uniqueId,
        name,
        proxy: on(player.loginService, "proxy") ?? on(through.networkService, "proxy"),
        server: on(player.connectedService, "server"),
        onlineSince: moment(player.lastLoginTimeMillis),
      },
    ];
  });
  return { players, entries: list.length };
}

/** By name as people count: Lobby-2 before Lobby-10. */
const names = new Intl.Collator("en", { numeric: true });
export function byName(a: string, b: string): number {
  return names.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}
