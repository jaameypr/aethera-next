import { describe, it, expect } from "vitest";
import { overviewOf, type OverviewNetworkRow, type OverviewNodeRow } from "@/components/networks/diagram/overview";
import { overviewPicture } from "@/components/networks/diagram/overview-picture";
import { buildT, getTranslations } from "@/lib/i18n/index";

// The overview of Admin → Nodes: the panel, its networks, and every machine
// with how its runner is connected.

const words = { t: buildT(getTranslations("en")), locale: "en" };
const HUB = { id: "n1", key: "hub", name: "Hub" };

const row = (id: string, over: Partial<OverviewNodeRow> = {}): OverviewNodeRow => ({
  id,
  name: id,
  state: "active",
  online: true,
  connected: true,
  lastSeenAt: "2026-01-02T13:05:00.000Z",
  serverCount: 2,
  role: "servers",
  network: null,
  ...over,
});
const cloudnet = (id: string, over: Partial<OverviewNodeRow> = {}) => row(id, { role: "cloudnet", network: HUB, serverCount: 0, ...over });
const said = (id: string, over: Partial<OverviewNetworkRow["nodes"][number]> = {}) => ({ id, cloudnetAlive: true, local: false, services: 1, old: false, ...over });
const networks: OverviewNetworkRow[] = [
  { ...HUB, players: 21, old: false, nodes: [said("vm-1", { services: 4 }), said("own", { local: true })] },
  { id: "n2", key: "empty", name: "Empty", players: null, old: false, nodes: [] },
];
const overview = (nodes: OverviewNodeRow[], rows = networks) => overviewOf({ serverCount: 5, switchedOff: false }, nodes, rows);

describe("the overview", () => {
  it("has each network with its nodes, also one without any, and the server nodes beside them", () => {
    const { networks: found, serverNodes, local } = overview([row("s-1"), cloudnet("vm-1"), cloudnet("own")]);
    expect(found.map((n) => [n.name, n.machines.map((m) => m.name)])).toEqual([["Empty", []], ["Hub", ["own", "vm-1"]]]);
    expect(serverNodes.map((m) => [m.name, m.servers])).toEqual([["s-1", 2]]);
    expect(local).toEqual({ servers: 5, switchedOff: false });
  });

  it("says how each runner is connected, and since when one is away", () => {
    const { serverNodes } = overview([
      row("a"),
      row("b", { online: false }),
      row("c", { online: false, connected: false }),
      row("d", { online: false, connected: false, lastSeenAt: null }),
      row("e", { state: "pending", online: false, connected: false, lastSeenAt: null }),
    ]);
    expect(serverNodes.map((m) => [m.name, m.connection, m.since])).toEqual([
      ["a", "connected", null],
      ["b", "unserved", null],
      ["c", "away", Date.parse("2026-01-02T13:05:00.000Z")],
      ["d", "away", null],
      ["e", "waiting", null],
    ]);
    // Nothing can run on one that is not installed yet, so there is nothing to count.
    expect(serverNodes.at(-1)?.servers).toBeNull();
  });

  it("says of a node whose runner is connected that its CloudNet does not answer, and of a number that it is the last known", () => {
    const rows = [{ ...networks[0], old: true, nodes: [said("vm-1", { cloudnetAlive: false, services: 4, old: true }), said("own", { old: true })] }];
    const nodes = [cloudnet("vm-1"), cloudnet("own"), cloudnet("new")];
    expect(overview(nodes, rows).networks[0].machines.map((m) => [m.name, m.connection])).toEqual([["new", "connected"], ["own", "connected"], ["vm-1", "silent"]]);
    const { boxes, lines } = overviewPicture(overview(nodes, rows), words);
    const box = (id: string) => boxes.find((b) => b.id === id)!;
    expect(box("machine:vm-1")).toMatchObject({ lines: ["CloudNet is down or cut off · 4 services (last known)"], tone: "inRound" });
    expect(box("machine:own").lines).toEqual(["Connected · 1 service (last known)"]);
    expect(box("network:n1").lines).toEqual(["3 nodes · 21 players (last known)"]);
    expect(lines.find((l) => l.id === "network:n1>machine:vm-1")!.look).not.toBe("live");
    // It went away after the networks were read.
    const later = overviewPicture(overview([cloudnet("vm-1", { online: false, connected: false })]), words);
    expect(later.boxes.find((b) => b.id === "machine:vm-1")!.lines[0]).toMatch(/4 services \(last known\)$/);
  });

  it("leaves out a revoked node", () => {
    expect(overview([row("old", { state: "revoked", online: false })]).serverNodes).toEqual([]);
  });

  it("marks a force-mode node, never a server node", () => {
    const local = [{ ...networks[0], nodes: [said("own", { local: true }), said("s-1", { local: true })] }];
    const { networks: found, serverNodes } = overview([cloudnet("own"), cloudnet("vm-1"), row("s-1")], local);
    expect(found[0].machines.map((m) => [m.name, m.forced])).toEqual([["own", true], ["vm-1", false]]);
    expect(serverNodes[0].forced).toBe(false);
  });

  it("shows a node of a network made after the page was loaded, or that is gone", () => {
    const { networks: found } = overview([cloudnet("new", { network: { id: "n9", key: "new", name: "New" } }), cloudnet("lost", { network: null })], []);
    expect(found.map((n) => [n.name, n.machines.length])).toEqual([["", 1], ["New", 1]]);
  });
});

describe("its picture", () => {
  const nodes = [row("s-1"), row("s-2", { online: false, connected: false }), cloudnet("vm-1"), cloudnet("own")];
  const picture = overviewPicture(overview(nodes), words);
  const box = (id: string) => picture.boxes.find((b) => b.id === id)!;

  it("goes from the panel over the networks to the machines, all machines in one column", () => {
    expect(box("panel").x).toBeLessThan(box("network:n1").x);
    expect(box("network:n1").x).toBeLessThan(box("machine:vm-1").x);
    for (const id of ["machine:own", "machine:local", "machine:s-1", "machine:s-2"]) expect(box(id).x, id).toBe(box("machine:vm-1").x);
  });

  it("has them in order from the top, and none on another", () => {
    const order = ["machine:own", "machine:vm-1", "machine:local", "machine:s-1", "machine:s-2"].map((id) => box(id).y);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(box("network:n2").y).toBeLessThan(box("network:n1").y);
    order.slice(1).forEach((y, i) => expect(y - order[i]).toBeGreaterThanOrEqual(box("machine:own").height));
  });

  it("says the state of each connection, on the box and on its line", () => {
    const line = (id: string) => picture.lines.find((l) => l.id === id)!;
    expect(box("machine:vm-1")).toMatchObject({ lines: ["Connected · 4 services"], tone: "running", marks: [] });
    expect(box("machine:own").marks).toEqual(["Force mode"]);
    expect(box("machine:local")).toMatchObject({ title: "This machine", lines: ["5 servers"] });
    expect(box("machine:s-2")).toMatchObject({ lines: [expect.stringMatching(/^Disconnected since .+ · 2 servers$/)], old: true, tone: "away" });
    expect(line("panel>machine:s-2").look).toBe("away");
    expect(line("network:n1>machine:vm-1").look).toBe("live");
    expect(line("panel>network:n2").look).toBe("idle");
    for (const l of picture.lines) expect(l.path).not.toMatch(/NaN|undefined/);
  });

  it("is the same for the same machines, whatever their state", () => {
    const places = (p: typeof picture) => p.boxes.map(({ id, x, y }) => [id, x, y]);
    const away = nodes.map((n) => ({ ...n, online: false, connected: false, serverCount: 9 })).reverse();
    expect(places(overviewPicture(overview(away), words))).toEqual(places(picture));
  });
});
