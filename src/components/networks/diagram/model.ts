import type {
  NetworkNodeState,
  NetworkServiceState,
  NetworkState,
  ServiceKind,
} from "@/lib/networks/state-types";
import { isAway, isOld, nodeOf, playersOn, playersOnline } from "@/lib/networks/state-facts";

export { isAway, isOld, nodeOf, playersOn, playersOnline };

/**
 * A network's live state (#58) as its page shows it: the services in their
 * game modes and on their machines, and the players between a proxy and a
 * server. The diagrams, the list and the side panel all read this, so they
 * show the same. Pure: no texts, no places.
 */

/** Lobby-2 before Lobby-10, the same for everybody. */
const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;

/** `letGo`: a static one that CloudNet lists no more since it stopped. The panel remembers it, and it can be started again. */
export interface ShownService extends NetworkServiceState {
  letGo?: true;
}

/** Every service there is to show: those CloudNet lists, and the static ones it let go of, as stopped. */
export function servicesOf(state: NetworkState): ShownService[] {
  // Before the first read nobody knows what they do.
  if (state.readAt === null || state.remembered.length === 0) return state.services;
  const kinds = new Map(state.tasks.map((task) => [task.name, task.kind]));
  const names = new Map(state.nodes.map((node) => [node.id, node.cloudnetNode]));
  return [
    ...state.services,
    ...state.remembered.map(
      ({ name, task, nodeId }): ShownService => ({
        name,
        task,
        nodeId,
        letGo: true,
        uniqueId: "",
        kind: kinds.get(task) ?? "server",
        static: true,
        cloudnetNode: (nodeId !== null && names.get(nodeId)) || "",
        phase: "stopped",
        players: null,
        maxPlayers: null,
        motd: null,
        startedAt: null,
        cpuPercent: null,
        memory: null,
        port: null,
      }),
    ),
  ];
}

/** CloudNet was read, and there is neither a game mode nor a service: time for the first steps. */
export function isEmpty(state: NetworkState): boolean {
  return state.readAt !== null && state.tasks.length === 0 && servicesOf(state).length === 0;
}

/** A game mode (or the proxies' task) with its services, by name. */
export interface TaskView {
  name: string;
  kind: ServiceKind;
  static: boolean;
  /** null: CloudNet has a service of it, but not the task (any more). */
  minServices: number | null;
  maintenance: boolean;
  groups: readonly string[];
  services: ShownService[];
  /** On all its services; null when nobody knows (no Bridge module). */
  players: number | null;
}

/** A machine with its services. */
export interface MachineView {
  /** The panel's id of the node, or `cloudnet:<name>` for one the panel does not know. */
  id: string;
  name: string;
  node: NetworkNodeState | null;
  proxies: ShownService[];
  servers: ShownService[];
}

/** The tasks by name, also one that only a service names. */
export function tasksOf(state: NetworkState): TaskView[] {
  const views = new Map<string, TaskView>();
  for (const { name, kind, static: keeps, minServices, maintenance, groups } of state.tasks) {
    views.set(name, { name, kind, static: keeps, minServices, maintenance, groups, services: [], players: null });
  }
  for (const s of servicesOf(state)) {
    let view = views.get(s.task);
    if (!view) {
      view = { name: s.task, kind: s.kind, static: s.static, minServices: null, maintenance: false, groups: [], services: [], players: null };
      views.set(s.task, view);
    }
    view.services.push(s);
  }
  for (const view of views.values()) {
    view.services.sort((a, b) => byName(a.name, b.name));
    view.players = playersOn(view.services, state.bridge);
  }
  return [...views.values()].sort((a, b) => byName(a.name, b.name));
}

/** Nodes the panel does not know, each with a box of its own; the services on any more share one. */
const UNKNOWN_APART = 8;
const OTHER_UNKNOWN = "cloudnet:";

/** The machines by name; those the panel does not know come last. */
export function machinesOf(state: NetworkState): MachineView[] {
  const views = new Map<string, MachineView>();
  for (const node of [...state.nodes].sort((a, b) => byName(a.name, b.name))) {
    views.set(node.id, { id: node.id, name: node.name, node, proxies: [], servers: [] });
  }
  const order = (a: NetworkServiceState, b: NetworkServiceState) =>
    byName(a.cloudnetNode, b.cloudnetNode) || byName(a.task, b.task) || byName(a.name, b.name);
  for (const s of [...servicesOf(state)].sort(order)) {
    // Nobody knows where its files are: it is in its game mode only.
    if (s.letGo && (s.nodeId === null || !views.has(s.nodeId))) continue;
    let id = s.nodeId !== null && views.has(s.nodeId) ? s.nodeId : `cloudnet:${s.cloudnetNode}`;
    if (!views.has(id) && views.size >= state.nodes.length + UNKNOWN_APART) id = OTHER_UNKNOWN;
    let view = views.get(id);
    if (!view) {
      view = { id, name: id === OTHER_UNKNOWN ? "…" : s.cloudnetNode, node: null, proxies: [], servers: [] };
      views.set(id, view);
    }
    (s.kind === "proxy" ? view.proxies : view.servers).push(s);
  }
  return [...views.values()];
}

/** How many players came in through `proxies` and are on `servers`; null when nobody knows. */
export function playersBetween(
  state: NetworkState,
  proxies: readonly NetworkServiceState[],
  servers: readonly NetworkServiceState[],
): number | null {
  if (!state.players) return null;
  const from = new Set(proxies.map((s) => s.name));
  const to = new Set(servers.map((s) => s.name));
  return state.players.filter((p) => p.proxy !== null && p.server !== null && from.has(p.proxy) && to.has(p.server)).length;
}

/**
 * The same for every way at once, counted in one go: hundreds of game modes
 * or dozens of machines, each with every proxy, would else read the players
 * thousands of times. The maps say which group each proxy and each server is in.
 */
export function playersByWay(
  state: NetworkState,
  fromOf: ReadonlyMap<string, string>,
  toOf: ReadonlyMap<string, string>,
): (from: string, to: string) => number | null {
  if (!state.players) return () => null;
  const counts = new Map<string, Map<string, number>>();
  for (const { proxy, server } of state.players) {
    const from = proxy === null ? undefined : fromOf.get(proxy);
    const to = server === null ? undefined : toOf.get(server);
    if (from === undefined || to === undefined) continue;
    const there = counts.get(from) ?? new Map<string, number>();
    counts.set(from, there.set(to, (there.get(to) ?? 0) + 1));
  }
  return (from, to) => counts.get(from)?.get(to) ?? 0;
}

// ---------------------------------------------------------------------------
// Places: which cell of its box a service has
// ---------------------------------------------------------------------------

/** Cells of a game mode's box, at most. With more services the last cell says how many are not drawn. */
export const TASK_CELLS = 8;
/** The same where there are many game modes. */
export const TASK_CELLS_OF_MANY = 5;
/** More game modes than these are many: they take several rows. */
export const TASKS_IN_ONE_ROW = 6;
/** Game modes drawn at most. With more, the last box stands for those that are not. */
export const MODES_DRAWN = 30;
/** Cells for servers on a machine. */
export const MACHINE_CELLS = 24;
/** The same where there are many machines. */
export const MACHINE_CELLS_OF_MANY = 6;
/** More machines than these are many. */
export const MACHINES_IN_DETAIL = 12;
/** Lines from proxies to the servers on many machines, at most: those with the most players. */
export const LINES_OF_MANY = 60;
/** Proxies drawn one by one above the game modes; more share one box. */
export const PROXIES_APART = 4;

export const taskCells = (tasks: number) => (tasks > TASKS_IN_ONE_ROW ? TASK_CELLS_OF_MANY : TASK_CELLS);
export const machineCells = (machines: number) => (machines > MACHINES_IN_DETAIL ? MACHINE_CELLS_OF_MANY : MACHINE_CELLS);
/** Columns of a machine's box. */
export const machineColumns = (machines: number) => (machines > 1 ? 3 : 4);

/** Per box: the cell of each of its services, by the service's name. */
export type Places = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** The game modes, parted into those that are drawn and those that are not. By name, so a mode does not come and go. */
export function modesOf(state: NetworkState): { drawn: TaskView[]; folded: TaskView[] } {
  const modes = tasksOf(state).filter((task) => task.kind === "server");
  const drawn = modes.length > MODES_DRAWN ? MODES_DRAWN - 1 : modes.length;
  return { drawn: modes.slice(0, drawn), folded: modes.slice(drawn) };
}

export const PROXIES_BOX = "proxies";
export const taskBox = (task: string) => `task:${task}`;
export const proxiesOn = (machine: string) => `proxies:${machine}`;
export const serversOn = (machine: string) => `servers:${machine}`;

/**
 * A service keeps its cell for as long as it runs, and a new one takes the
 * first free cell: with servers that come and go every round, no other box
 * moves. One beyond `cells` was not drawn, so it may move up.
 */
function keepCells(
  before: ReadonlyMap<string, number> | undefined,
  services: readonly NetworkServiceState[],
  cells: number,
): Map<string, number> {
  const kept = new Map<string, number>();
  for (const { name } of services) {
    const cell = before?.get(name);
    if (cell !== undefined && cell < cells) kept.set(name, cell);
  }
  const taken = new Set(kept.values());
  let next = 0;
  for (const { name } of services) {
    if (kept.has(name)) continue;
    while (taken.has(next)) next++;
    kept.set(name, next);
    taken.add(next);
  }
  return kept;
}

/** The cells of every service in every box of both views, from where they were before. */
export function placeServices(before: Places | null, state: NetworkState): Places {
  const places = new Map<string, ReadonlyMap<string, number>>();
  const put = (box: string, services: readonly NetworkServiceState[], cells: number) =>
    places.set(box, keepCells(before?.get(box), services, cells));

  const tasks = tasksOf(state);
  const modes = tasks.filter((t) => t.kind === "server");
  for (const task of modes) put(taskBox(task.name), task.services, taskCells(modes.length));
  put(PROXIES_BOX, tasks.flatMap((t) => (t.kind === "proxy" ? t.services : [])), TASK_CELLS);

  const machines = machinesOf(state);
  for (const machine of machines) {
    put(proxiesOn(machine.id), machine.proxies, machineColumns(machines.length));
    put(serversOn(machine.id), machine.servers, machineCells(machines.length));
  }
  return places;
}

/** What a box of at most `cells` cells draws. */
export interface Cells {
  shown: { service: ShownService; cell: number }[];
  /** Not drawn one by one: the last cell stands for them. */
  folded: ShownService[];
  /** Cells up to the last one in use. */
  used: number;
}

export function cellsOf(
  services: readonly ShownService[],
  places: ReadonlyMap<string, number> | undefined,
  cells: number,
): Cells {
  const placed = services
    .map((service, i) => ({ service, cell: places?.get(service.name) ?? i }))
    .sort((a, b) => a.cell - b.cell);
  const used = (placed.at(-1)?.cell ?? -1) + 1;
  if (used <= cells) return { shown: placed, folded: [], used };
  return {
    shown: placed.filter((p) => p.cell < cells - 1),
    folded: placed.filter((p) => p.cell >= cells - 1).map((p) => p.service),
    used: cells,
  };
}

// ---------------------------------------------------------------------------
// What is looked at in the side panel
// ---------------------------------------------------------------------------

export type Subject =
  | { kind: "service"; service: ShownService }
  | { kind: "task"; task: TaskView }
  | { kind: "machine"; machine: MachineView }
  /** The game modes that are not drawn. */
  | { kind: "modes"; tasks: TaskView[] }
  | { kind: "players" };

export const PLAYERS = "players";
export const MORE_MODES = "modes";
export const serviceSubject = (name: string) => `service:${name}`;
export const taskSubject = (name: string) => `task:${name}`;
export const machineSubject = (id: string) => `machine:${id}`;

/** What an id of a box stands for now; null when it is gone. */
export function subjectOf(id: string, state: NetworkState): Subject | null {
  if (id === PLAYERS) return { kind: "players" };
  if (id === MORE_MODES) {
    const { folded } = modesOf(state);
    return folded.length > 0 ? { kind: "modes", tasks: folded } : null;
  }
  const cut = id.indexOf(":");
  const rest = id.slice(cut + 1);
  switch (id.slice(0, cut)) {
    case "service": {
      const service = servicesOf(state).find((s) => s.name === rest);
      return service ? { kind: "service", service } : null;
    }
    case "task": {
      const task = tasksOf(state).find((t) => t.name === rest);
      return task ? { kind: "task", task } : null;
    }
    case "machine": {
      const machine = machinesOf(state).find((m) => m.id === rest);
      return machine ? { kind: "machine", machine } : null;
    }
    default:
      return null;
  }
}
