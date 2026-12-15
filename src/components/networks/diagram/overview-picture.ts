import { Graph, layout, type EdgeLabel, type GraphLabel, type NodeLabel, type OrderConstraint } from "@dagrejs/dagre";
import type { Overview, OverviewMachine } from "./overview";
import { curveRight, type LineLook, type Picture, type PictureBox, type Tone } from "./picture";
import { localLine, machineLine, networkLine } from "./overview-texts";
import type { Words } from "./texts";

/**
 * The picture of the overview (#58): the panel, its networks, and on the
 * right every machine. dagre finds the places; it is told the order, so that
 * the same overview always looks the same.
 */

const K = "networkDiagram.overview";

const PANEL = { width: 170, height: 60 };
const NETWORK = { width: 210, height: 60 };
const MACHINE = { width: 250, height: 60 };

const TONES: Record<OverviewMachine["connection"], Tone> = {
  connected: "running",
  unserved: "inRound",
  away: "away",
  waiting: "starting",
};

type Part = Omit<PictureBox, "x" | "y">;
type Link = { from: string; to: string; look: LineLook; ranks: 1 | 2 };

const lookOf = (machine: OverviewMachine): LineLook =>
  machine.connection === "connected" ? "live" : machine.connection === "waiting" ? "idle" : "away";

export function overviewPicture(overview: Overview, words: Words): Picture {
  const { t } = words;
  const panel: Part = { id: "panel", kind: "panel", ...PANEL, title: t(`${K}.panel`), lines: [] };
  const networks: Part[] = [];
  const machines: Part[] = [];
  const links: Link[] = [];

  const machineBox = (machine: OverviewMachine): Part => ({
    id: `machine:${machine.id}`,
    kind: "machine",
    ...MACHINE,
    title: machine.name,
    lines: [machineLine(machine, words)],
    tone: TONES[machine.connection],
    old: machine.connection === "away",
    marks: machine.forced ? [t("networkDiagram.local")] : [],
  });

  for (const network of overview.networks) {
    const id = `network:${network.id}`;
    networks.push({
      id,
      kind: "network",
      ...NETWORK,
      title: network.name || t(`${K}.unknownNetwork`),
      lines: [networkLine(network, words)],
    });
    // The panel reaches a network as long as one of its machines is there.
    const looks = network.machines.map(lookOf);
    links.push({
      from: panel.id,
      to: id,
      ranks: 1,
      look: looks.includes("live") ? "live" : looks.includes("away") ? "away" : "idle",
    });
    for (const machine of network.machines) {
      const box = machineBox(machine);
      machines.push(box);
      links.push({ from: id, to: box.id, ranks: 1, look: lookOf(machine) });
    }
  }
  const own: Part = {
    id: "machine:local",
    kind: "machine",
    ...MACHINE,
    title: t(`${K}.localHost`),
    lines: [localLine(overview.local, words)],
    tone: overview.local.switchedOff ? "stopped" : "running",
  };
  machines.push(own);
  links.push({ from: panel.id, to: own.id, ranks: 2, look: overview.local.switchedOff ? "idle" : "live" });
  for (const node of overview.serverNodes) {
    const box = machineBox(node);
    machines.push(box);
    links.push({ from: panel.id, to: box.id, ranks: 2, look: lookOf(node) });
  }

  const graph = new Graph<GraphLabel, NodeLabel, EdgeLabel>();
  graph.setGraph({ rankdir: "LR", nodesep: 16, ranksep: 70, edgesep: 16, rankalign: "top" });
  const parts = [panel, ...networks, ...machines];
  for (const { id, width, height } of parts) graph.setNode(id, { width, height });
  for (const { from, to, ranks } of links) graph.setEdge(from, to, { minlen: ranks });
  const inOrder = (list: Part[]): OrderConstraint[] => list.slice(1).map((right, i) => ({ left: list[i].id, right: right.id }));
  layout(graph, { constraints: [...inOrder(networks), ...inOrder(machines)] });

  const boxes = parts.map((part): PictureBox => {
    // dagre says where the middle is.
    const { x = 0, y = 0 } = graph.node(part.id);
    return { ...part, x: Math.round(x - part.width / 2), y: Math.round(y - part.height / 2) };
  });
  const placed = new Map(boxes.map((box) => [box.id, box]));
  return {
    boxes,
    lines: links.map(({ from, to, look }) => {
      const a = placed.get(from)!;
      const b = placed.get(to)!;
      // The first two of its points are the way out of the box: that one is ours.
      const through = (graph.edge(from, to).points ?? []).slice(2, -1);
      return {
        id: `${from}>${to}`,
        from,
        to,
        path: curveRight([
          { x: a.x + a.width, y: a.y + a.height / 2 },
          ...through,
          { x: b.x, y: b.y + b.height / 2 },
        ]),
        width: 2,
        look,
      };
    }),
    shape: JSON.stringify(parts.map((part) => part.id)),
  };
}
