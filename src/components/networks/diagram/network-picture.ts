import type { NetworkLink, NetworkServiceState, NetworkState } from "@/lib/networks/state-types";
import {
  LINES_OF_MANY,
  MACHINES_IN_DETAIL,
  MORE_MODES,
  PLAYERS,
  PROXIES_APART,
  PROXIES_BOX,
  TASK_CELLS,
  TASKS_IN_ONE_ROW,
  cellsOf,
  isAway,
  isOld,
  machineCells,
  machineColumns,
  machineSubject,
  machinesOf,
  modesOf,
  playersBetween,
  playersByWay,
  playersOn,
  playersOnline,
  proxiesOn,
  serversOn,
  serviceSubject,
  taskBox,
  taskCells,
  taskSubject,
  tasksOf,
  type Cells,
  type MachineView,
  type Places,
  type ShownService,
  type TaskView,
} from "./model";
import {
  centred,
  curveDown,
  elbow,
  lineWidth,
  type LineLook,
  type Picture,
  type PictureBox,
  type PictureLine,
  type Point,
} from "./picture";
import {
  connectionText,
  countText,
  fillText,
  linkTexts,
  loadText,
  phaseText,
  servicesText,
  taskText,
  toneOf,
  type Words,
} from "./texts";

/**
 * The two pictures of a network (#58): what there is (players, proxies, game
 * modes and their servers), and where it runs (a box per machine).
 *
 * Where a box lies comes from what the network is made of and from the cells
 * of the services (model.ts), never from how many players there are: they
 * only change a line's width and the texts. All game modes' boxes have one
 * width, so a server that starts makes its own box longer and moves nothing
 * beside it.
 */

const K = "networkDiagram";

const CELL = { width: 176, height: 48 };
const GAP = 8;
const PAD = 12;
const PLAYERS_SIZE = { width: 150, height: 44 };

const rowsOf = (cells: number, columns: number) => Math.max(1, Math.ceil(cells / columns));
const gridHeight = (rows: number) => rows * CELL.height + (rows - 1) * GAP;
const middle = (box: { x: number; width: number }) => box.x + box.width / 2;

function serviceBox(
  service: ShownService,
  state: NetworkState,
  words: Words,
  at: Point,
  size: { width: number; height: number } = CELL,
): PictureBox {
  const { t } = words;
  // One that CloudNet let go of is only still known of, too.
  const old = isOld(service, state) || service.letGo === true;
  const phase = phaseText(service, state, t);
  const fill = service.phase === "stopped" ? null : fillText(service);
  const machine = state.nodes.find((n) => n.id === service.nodeId);
  const away = machine && isAway(machine) ? connectionText(machine, words) : null;
  return {
    ...at,
    ...size,
    id: serviceSubject(service.name),
    kind: service.kind === "proxy" ? "proxy" : "cell",
    title: service.name,
    lines: [fill === null ? phase : `${fill} · ${phase}`],
    tone: toneOf(service),
    old,
    opens: serviceSubject(service.name),
    label: [
      service.name,
      service.task,
      phase,
      ...(service.players === null ? [] : [countText(service.players, t)]),
      machine?.name ?? service.cloudnetNode,
      ...(away ? [away] : []),
    ].join(", "),
  };
}

/** The services of a box in their cells, and one for those that are not drawn. */
function cellBoxes(
  cells: Cells,
  columns: number,
  limit: number,
  corner: Point,
  state: NetworkState,
  words: Words,
  more: { id: string; opens: string },
): PictureBox[] {
  const at = (cell: number): Point => ({
    x: corner.x + (cell % columns) * (CELL.width + GAP),
    y: corner.y + Math.floor(cell / columns) * (CELL.height + GAP),
  });
  const boxes = cells.shown.map(({ service, cell }) => serviceBox(service, state, words, at(cell)));
  if (cells.folded.length > 0) {
    const players = playersOn(cells.folded, state.bridge);
    const title = words.t(`${K}.more`, { count: cells.folded.length });
    const lines = players === null ? [] : [countText(players, words.t)];
    boxes.push({
      ...at(limit - 1),
      ...CELL,
      id: more.id,
      kind: "cell",
      title,
      lines,
      opens: more.opens,
      label: [title, ...lines, words.t(`${K}.moreHint`)].join(", "),
    });
  }
  return boxes;
}

/** A proxy box, or several as one: where lines to the servers begin. */
interface Gate {
  box: string;
  from: Point;
  proxies: NetworkServiceState[];
  old: boolean;
}

const lookOf = (players: number | null, old: boolean): LineLook => (old ? "away" : players ? "live" : "idle");

/** The number on a line, where it arrives; none for nobody. */
const numberAt = (players: number | null, at: Point) =>
  players ? { text: { value: String(players), x: at.x, y: at.y - 14 } } : {};

function playersBox(state: NetworkState, words: Words): PictureBox {
  const online = playersOnline(state);
  const title = words.t(`${K}.players`);
  const line = online === null ? words.t(`${K}.countUnknown`) : words.t(`${K}.online`, { count: online });
  return {
    x: -PLAYERS_SIZE.width / 2,
    y: 0,
    ...PLAYERS_SIZE,
    id: PLAYERS,
    kind: "players",
    title,
    lines: [line],
    opens: PLAYERS,
    label: `${title}, ${line}`,
  };
}

// ---------------------------------------------------------------------------
// What there is: players → proxies → game modes
// ---------------------------------------------------------------------------

const PROXY = { width: 200, height: 56 };
const TASK_HEAD = 46;
const TASK_WIDTH = CELL.width + 2 * PAD;
const TASK_GAP = 24;
/** Between the middle boxes of a row, where the line to the next rows goes through. */
const SPINE_GAP = 56;
const RANK_GAP = 76;
/** Where two proxies' lines arrive at one box. */
const ARRIVAL_GAP = 34;

export function logicalPicture(state: NetworkState, places: Places, words: Words): Picture {
  const { t } = words;
  const { drawn, folded } = modesOf(state);
  const modes = drawn.length + folded.length;
  const proxyTasks = tasksOf(state).filter((task) => task.kind === "proxy");
  const players = playersBox(state, words);
  const boxes: PictureBox[] = [players];
  const lines: PictureLine[] = [];

  // The proxies. A proxies' task without a running one keeps its place.
  const gates: Gate[] = [];
  let y = PLAYERS_SIZE.height + RANK_GAP * 0.7;
  const proxies = proxyTasks.flatMap((task) => task.services);
  const proxyRow = proxyTasks.flatMap((task): (NetworkServiceState | TaskView)[] => (task.services.length ? task.services : [task]));
  if (proxyRow.length > PROXIES_APART) {
    const cells = cellsOf(proxies, places.get(PROXIES_BOX), TASK_CELLS);
    const columns = PROXIES_APART;
    const box = taskLikeBox(
      {
        id: PROXIES_BOX,
        title: t(`${K}.proxies`),
        line: servicesText(proxies.length, t),
        opens: proxyTasks.length === 1 ? taskSubject(proxyTasks[0].name) : undefined,
      },
      cells.used,
      columns,
      { x: -(columns * (CELL.width + GAP) - GAP + 2 * PAD) / 2, y },
    );
    boxes.push(
      box,
      ...cellBoxes(cells, columns, TASK_CELLS, { x: box.x + PAD, y: box.y + TASK_HEAD }, state, words, {
        id: `more:${PROXIES_BOX}`,
        opens: taskSubject(cells.folded[0]?.task ?? ""),
      }),
    );
    gates.push({ box: box.id, from: { x: 0, y: box.y + box.height }, proxies, old: state.stale });
    y += box.height + RANK_GAP;
  } else if (proxyTasks.length > 0) {
    const starts = centred(proxyRow.map(() => PROXY.width), TASK_GAP);
    proxyRow.forEach((item, i) => {
      const at = { x: starts[i], y };
      if ("uniqueId" in item) {
        boxes.push(serviceBox(item, state, words, at, PROXY));
        gates.push({
          box: serviceSubject(item.name),
          from: { x: at.x + PROXY.width / 2, y: y + PROXY.height },
          proxies: [item],
          old: isOld(item, state),
        });
      } else {
        const line = t(`${K}.noneRuns`);
        boxes.push({
          ...at,
          ...PROXY,
          id: taskBox(item.name),
          kind: "proxy",
          title: item.name,
          lines: [line],
          tone: "stopped",
          opens: taskSubject(item.name),
          label: `${item.name}, ${line}`,
        });
      }
    });
    y += PROXY.height + RANK_GAP;
  }
  for (const gate of gates) {
    const box = boxes.find((b) => b.id === gate.box)!;
    const count = playersOn(gate.proxies, state.bridge);
    lines.push({
      id: `players>${gate.box}`,
      from: PLAYERS,
      to: gate.box,
      path: curveDown({ x: 0, y: PLAYERS_SIZE.height }, { x: middle(box), y: box.y }),
      width: lineWidth(count),
      look: lookOf(count, gate.old),
    });
  }

  // The game modes, in one row or several.
  const inRows: (TaskView | null)[] = folded.length > 0 ? [...drawn, null] : drawn;
  const perRow =
    inRows.length <= TASKS_IN_ONE_ROW ? Math.max(1, inRows.length) : Math.max(TASKS_IN_ONE_ROW, Math.ceil(Math.sqrt(inRows.length * 2)));
  const limit = taskCells(modes);
  // null stands for the game modes that are not drawn.
  const rows: (TaskView | null)[][] = [];
  for (let i = 0; i < inRows.length; i += perRow) rows.push(inRows.slice(i, i + perRow));
  const foldedServices = folded.flatMap((task) => task.services);
  const servicesIn = (task: TaskView | null) => (task ? task.services : foldedServices);
  const severalRows = rows.length > 1;

  let joint: { id: string; at: Point } | null = null;
  for (const [r, row] of rows.entries()) {
    const starts = severalRows ? aroundSpine(row.length) : centred(row.map(() => TASK_WIDTH), TASK_GAP);
    if (severalRows) {
      // One line carries everybody for this row and those below; it parts here.
      const at = { x: 0, y: y - RANK_GAP / 2 };
      const id = `joint:${r}`;
      boxes.push({ id, kind: "joint", x: at.x - 3, y: at.y - 3, width: 6, height: 6, title: "", lines: [] });
      const below = rows.slice(r).flat().flatMap(servicesIn);
      if (joint === null) {
        for (const gate of gates) {
          const count = playersBetween(state, gate.proxies, below);
          lines.push({
            id: `${gate.box}>${id}`,
            from: gate.box,
            to: id,
            path: curveDown(gate.from, at),
            width: lineWidth(count),
            look: lookOf(count, gate.old),
          });
        }
      } else {
        const count = playersBetween(state, proxies, below);
        lines.push({
          id: `${joint.id}>${id}`,
          from: joint.id,
          to: id,
          path: `M0,${joint.at.y} L0,${at.y}`,
          width: lineWidth(count),
          look: lookOf(count, state.stale),
        });
      }
      joint = { id, at };
    }

    let lowest = y;
    for (const [i, task] of row.entries()) {
      const at = { x: starts[i], y };
      const inside = task ? modeBoxes(task, limit, at, state, places, words) : [moreModesBox(folded, at, state, words)];
      const box = inside[0];
      boxes.push(...inside);
      lowest = Math.max(lowest, box.y + box.height);

      const services = servicesIn(task);
      const old = state.stale || (services.length > 0 && services.every((s) => isOld(s, state)));
      if (joint !== null) {
        const count = playersBetween(state, proxies, services);
        const to = { x: middle(box), y: box.y };
        lines.push({
          id: `${joint.id}>${box.id}`,
          from: joint.id,
          to: box.id,
          path: curveDown(joint.at, to),
          width: lineWidth(count),
          look: lookOf(count, old),
          ...numberAt(count, to),
        });
        continue;
      }
      for (const [g, gate] of gates.entries()) {
        const count = playersBetween(state, gate.proxies, services);
        const to = { x: middle(box) + (g - (gates.length - 1) / 2) * ARRIVAL_GAP, y: box.y };
        lines.push({
          id: `${gate.box}>${box.id}`,
          from: gate.box,
          to: box.id,
          path: curveDown(gate.from, to),
          width: lineWidth(count),
          look: lookOf(count, old || gate.old),
          ...numberAt(count, to),
        });
      }
    }
    y = lowest + RANK_GAP;
  }

  return { boxes, lines, shape: JSON.stringify(["logical", inRows.map((m) => m?.name ?? null), proxyTasks.map((p) => p.name)]) };
}

/** A game mode's box, and then its servers in it. */
function modeBoxes(task: TaskView, limit: number, at: Point, state: NetworkState, places: Places, words: Words): PictureBox[] {
  const { t } = words;
  const cells = cellsOf(task.services, places.get(taskBox(task.name)), limit);
  const reserved = Math.min(limit, Math.max(cells.used, task.minServices ?? 0));
  const line = taskText(task, t);
  const marks = task.maintenance ? [t(`${K}.maintenance`)] : [];
  const opens = taskSubject(task.name);
  const box = taskLikeBox(
    {
      id: taskBox(task.name),
      title: task.name,
      line,
      opens,
      marks,
      label: [
        task.name,
        line,
        ...marks,
        servicesText(task.services.length, t),
        ...(task.players === null ? [] : [countText(task.players, t)]),
      ].join(", "),
    },
    reserved,
    1,
    at,
  );
  const corner = { x: box.x + PAD, y: box.y + TASK_HEAD };
  return [box, ...cellBoxes(cells, 1, limit, corner, state, words, { id: `more:${box.id}`, opens })];
}

/** The box for the game modes that are not drawn. */
function moreModesBox(folded: readonly TaskView[], at: Point, state: NetworkState, words: Words): PictureBox {
  const { t } = words;
  const services = folded.flatMap((task) => task.services);
  const players = playersOn(services, state.bridge);
  const title = t(`${K}.moreModes`, { count: folded.length });
  const line = servicesText(services.length, t);
  return {
    ...at,
    width: TASK_WIDTH,
    height: TASK_HEAD + PAD,
    id: MORE_MODES,
    kind: "task",
    title,
    lines: [line],
    opens: MORE_MODES,
    label: [title, line, ...(players === null ? [] : [countText(players, t)]), t(`${K}.moreHint`)].join(", "),
  };
}

/** Where the boxes of a row start, half of them on each side of the line that goes through it. */
function aroundSpine(count: number): number[] {
  const left = Math.ceil(count / 2);
  return Array.from({ length: count }, (_, i) =>
    i < left
      ? -SPINE_GAP / 2 - (left - i) * TASK_WIDTH - (left - i - 1) * TASK_GAP
      : SPINE_GAP / 2 + (i - left) * (TASK_WIDTH + TASK_GAP),
  );
}

/** A box with a title and cells under it. */
function taskLikeBox(
  texts: { id: string; title: string; line: string; opens?: string; marks?: string[]; label?: string },
  cells: number,
  columns: number,
  at: Point,
): PictureBox {
  return {
    ...at,
    width: columns * (CELL.width + GAP) - GAP + 2 * PAD,
    height: TASK_HEAD + gridHeight(rowsOf(cells, columns)) + PAD,
    id: texts.id,
    kind: "task",
    title: texts.title,
    lines: [texts.line],
    marks: texts.marks,
    opens: texts.opens,
    label: texts.label ?? `${texts.title}, ${texts.line}`,
  };
}

// ---------------------------------------------------------------------------
// Where it runs: a box per machine
// ---------------------------------------------------------------------------

const MACHINE_HEAD = 76;
const MACHINE_GAP = 88;
/** Between the proxies and the servers of a machine: here the lines go from machine to machine. */
const LANE = 64;

export function physicalPicture(state: NetworkState, places: Places, words: Words): Picture {
  const { t } = words;
  const machines = machinesOf(state);
  const columns = machineColumns(machines.length);
  const cells = machineCells(machines.length);
  const width = columns * (CELL.width + GAP) - GAP + 4 * PAD;
  const perRow = machines.length <= 3 ? Math.max(1, machines.length) : Math.ceil(Math.sqrt(machines.length));
  // Every machine has room for proxies, as soon as the network has any: so the lanes are level.
  const hasProxies = state.tasks.some((task) => task.kind === "proxy") || machines.some((m) => m.proxies.length > 0);
  const proxyRoom = hasProxies ? CELL.height + LANE : 0;

  const players = playersBox(state, words);
  const boxes: PictureBox[] = [players];
  const lines: PictureLine[] = [];

  interface Placed {
    machine: MachineView;
    row: number;
    column: number;
    box: PictureBox;
    frame: PictureBox;
    /** The height of the proxies' lower edge: the lane is under it. */
    lane: number;
  }
  const placed: Placed[] = [];
  const gates: (Gate & { at: Placed })[] = [];
  let y = PLAYERS_SIZE.height + RANK_GAP;

  for (let first = 0, row = 0; first < machines.length; first += perRow, row++) {
    let lowest = y;
    const inRow = machines.slice(first, first + perRow);
    // The columns stand under each other, also in a last row that is not full.
    const starts = centred(Array.from({ length: perRow }, () => width), MACHINE_GAP);
    inRow.forEach((machine, column) => {
      const servers = cellsOf(machine.servers, places.get(serversOn(machine.id)), cells);
      const frameY = y + MACHINE_HEAD + proxyRoom;
      const frameHeight = gridHeight(rowsOf(servers.used, columns)) + 2 * PAD;
      const old = state.stale || (machine.node !== null && isAway(machine.node));
      const box = machineBox(machine, state, words, old, { x: starts[column], y }, width, MACHINE_HEAD + proxyRoom + frameHeight + PAD);
      const frame: PictureBox = {
        id: `frame:${machine.id}`,
        kind: "frame",
        x: box.x + PAD,
        y: frameY,
        width: width - 2 * PAD,
        height: frameHeight,
        title: "",
        lines: machine.servers.length === 0 ? [t(`${K}.noServers`)] : [],
        old,
      };
      const here: Placed = { machine, row, column, box, frame, lane: y + MACHINE_HEAD + CELL.height };
      placed.push(here);

      const proxies = cellsOf(machine.proxies, places.get(proxiesOn(machine.id)), columns);
      const proxyBoxes = cellBoxes(proxies, columns, columns, { x: box.x + 2 * PAD, y: y + MACHINE_HEAD }, state, words, {
        id: `more:proxies:${machine.id}`,
        opens: machineSubject(machine.id),
      });
      const serverBoxes = cellBoxes(servers, columns, cells, { x: box.x + 2 * PAD, y: frameY + PAD }, state, words, {
        id: `more:servers:${machine.id}`,
        opens: machineSubject(machine.id),
      });
      boxes.push(box, frame, ...proxyBoxes, ...serverBoxes);
      proxyBoxes.forEach((proxyBox, i) =>
        gates.push({
          box: proxyBox.id,
          from: { x: middle(proxyBox), y: here.lane },
          proxies: i < proxies.shown.length ? [proxies.shown[i].service] : proxies.folded,
          old,
          at: here,
        }),
      );
      lowest = Math.max(lowest, box.y + box.height);
    });
    y = lowest + MACHINE_GAP;
  }

  // The players come in on the machines that have a proxy.
  for (const here of placed) {
    if (here.machine.proxies.length === 0) continue;
    const count = playersOn(here.machine.proxies, state.bridge);
    const from = { x: 0, y: PLAYERS_SIZE.height };
    const to = { x: middle(here.box), y: here.box.y };
    const beside = here.box.x - MACHINE_GAP / 2 + 12;
    lines.push({
      id: `players>${here.box.id}`,
      from: PLAYERS,
      to: here.box.id,
      path:
        here.row === 0
          ? curveDown(from, to)
          : elbow([from, { x: 0, y: from.y + 24 }, { x: beside, y: from.y + 24 }, { x: beside, y: to.y - 24 }, { x: to.x, y: to.y - 24 }, to]),
      width: lineWidth(count),
      look: lookOf(count, here.box.old === true),
      ...numberAt(count, to),
    });
  }

  // From each proxy to the servers of each machine, its own and the others.
  const laneStep = Math.min(9, (LANE - 28) / Math.max(1, gates.length));
  const besideStep = Math.min(4, (MACHINE_GAP / 2 - 8) / Math.max(1, gates.length));
  const way = playersByWay(
    state,
    new Map(gates.flatMap((gate) => gate.proxies.map((proxy) => [proxy.name, gate.box] as const))),
    new Map(machines.flatMap((machine) => machine.servers.map((s) => [s.name, machine.id] as const))),
  );
  // From everyone to everyone would be thousands of lines where there are many machines.
  const many = machines.length > MACHINES_IN_DETAIL;
  const between: { count: number | null; line: PictureLine }[] = [];
  gates.forEach((gate, g) => {
    for (const there of placed) {
      if (there.machine.servers.length === 0) continue;
      const count = way(gate.box, there.machine.id);
      if (many && !count) continue;
      const spread = Math.min(ARRIVAL_GAP, (there.frame.width - 40) / Math.max(1, gates.length));
      const to = { x: middle(there.frame) + (g - (gates.length - 1) / 2) * spread, y: there.frame.y };
      const down = 10 + g * laneStep;
      const leave = gate.at.lane + down;
      const arrive = there.lane + down;
      // The free column between two machines, on the side the line comes from.
      const beside = (there.column > gate.at.column ? there.box.x - MACHINE_GAP / 2 : there.box.x + there.box.width + MACHINE_GAP / 2) - g * besideStep;
      const line: PictureLine = {
        id: `${gate.box}>${there.frame.id}`,
        from: gate.box,
        to: there.frame.id,
        path: elbow(
          there.row === gate.at.row
            ? [gate.from, { x: gate.from.x, y: leave }, { x: to.x, y: leave }, to]
            : [
                gate.from,
                { x: gate.from.x, y: leave },
                { x: beside, y: leave },
                { x: beside, y: arrive },
                { x: to.x, y: arrive },
                to,
              ],
        ),
        width: lineWidth(count),
        look: lookOf(count, gate.old || there.box.old === true),
        ...numberAt(count, to),
      };
      between.push({ count, line });
    }
  });

  const busiest = many ? between.sort((a, b) => (b.count ?? 0) - (a.count ?? 0)).slice(0, LINES_OF_MANY) : between;
  lines.push(...busiest.map(({ line }) => line));

  lines.push(...clusterLines(state, placed, width, many, words));

  return { boxes, lines, shape: JSON.stringify(["physical", machines.map((m) => m.id), hasProxies]) };
}

/** Where a machine is, for the lines of the cluster. */
interface Site {
  machine: MachineView;
  row: number;
  column: number;
  box: PictureBox;
}

const LINK_LOOK: Record<NetworkLink["state"], LineLook> = { connected: "cluster", apart: "away", joining: "idle", unknown: "idle" };

/**
 * The cluster: a line for every two of its nodes, a solid one only where
 * they are connected. Neighbours have a straight one, the others one that
 * goes around the machines between them. Of many machines only the
 * neighbours have one.
 */
function clusterLines(state: NetworkState, sites: readonly Site[], width: number, many: boolean, { t }: Words): PictureLine[] {
  const siteOf = new Map(sites.map((site) => [site.machine.id, site]));
  const top = (row: number) => sites.find((site) => site.row === row)!.box.y;
  // So that no two of them run on top of each other.
  let around = 0;
  return state.links.flatMap(({ nodes, state: link }): PictureLine[] => {
    const ends = nodes.map((id) => siteOf.get(id));
    if (!ends[0] || !ends[1]) return [];
    const [here, there] = (ends as Site[]).sort((a, b) => a.row - b.row || a.column - b.column);
    const [down, across] = [there.row - here.row, there.column - here.column];
    const beside = down === 0 && across === 1;
    const below = down === 1 && across === 0;
    if (many && !beside && !below) return [];
    const line = {
      id: `cluster:${here.box.id}>${there.box.id}`,
      from: here.box.id,
      to: there.box.id,
      width: 2,
      look: LINK_LOOK[link],
    };
    const value = t(`networkCluster.line.${link}`);
    if (beside || below) {
      const from = beside ? { x: here.box.x + width, y: here.box.y + 26 } : { x: here.box.x + 60, y: here.box.y + here.box.height };
      const to = beside ? { x: there.box.x, y: there.box.y + 26 } : { x: there.box.x + 60, y: there.box.y };
      return [
        {
          ...line,
          path: `M${from.x},${from.y} L${to.x},${to.y}`,
          text: { value, x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 - 12 },
        },
      ];
    }
    const nth = around++ % 5;
    const [inwards, lift] = [84 + nth * 12, 34 + nth * 7];
    const right = across > 0;
    const leave = { x: right ? here.box.x + width - inwards : here.box.x + inwards, y: down === 0 ? here.box.y : here.box.y + here.box.height };
    const arrive = { x: right ? there.box.x + inwards : there.box.x + width - inwards, y: there.box.y };
    // Above the row it arrives at, and where rows lie between, down the free column beside that machine.
    const last = there.box.y - lift;
    const first = down > 1 ? top(here.row + 1) - lift : last;
    const free = right ? there.box.x - MACHINE_GAP / 2 : there.box.x + width + MACHINE_GAP / 2;
    const way = [leave, { x: leave.x, y: first }, ...(down > 1 ? [{ x: free, y: first }, { x: free, y: last }] : []), { x: arrive.x, y: last }, arrive];
    return [
      {
        ...line,
        path: elbow(way),
        // The straight ones say it for those that are connected.
        ...(link === "connected" ? {} : { text: { value, x: leave.x + (right ? 1 : -1) * (inwards + MACHINE_GAP / 2), y: first - 9 } }),
      },
    ];
  });
}

function machineBox(
  machine: MachineView,
  state: NetworkState,
  words: Words,
  old: boolean,
  at: Point,
  width: number,
  height: number,
): PictureBox {
  const { t } = words;
  const { node } = machine;
  const count = servicesText(machine.proxies.length + machine.servers.length, t);
  const connection = node ? connectionText(node, words) : t(`${K}.unknownNode`);
  const marks = node ? [...(node.local ? [t(`${K}.local`)] : []), ...(node.draining ? [t(`${K}.draining`)] : [])] : [];
  const load = node ? loadText(node, words) : null;
  const lines = [`${connection} · ${count}`, ...(load ? [load] : [])];
  return {
    ...at,
    width,
    height,
    id: machineSubject(machine.id),
    kind: "machine",
    title: machine.name,
    lines,
    marks,
    tone: node && !isAway(node) ? "running" : "away",
    old,
    opens: machineSubject(machine.id),
    label: [machine.name, ...marks, ...lines, ...(node ? linkTexts(node.id, state, t) : [])].join(", "),
  };
}
