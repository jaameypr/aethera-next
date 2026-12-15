import { describe, it, expect } from "vitest";
import { placeServices } from "@/components/networks/diagram/model";
import { logicalPicture, physicalPicture } from "@/components/networks/diagram/network-picture";
import { elbow, lineWidth, type Picture, type Rect } from "@/components/networks/diagram/picture";
import { buildT, getTranslations } from "@/lib/i18n/index";
import type { NetworkState } from "@/lib/networks/state-types";
import { NODE_1, NODE_2, fullNetwork, largeNetwork, letGo, links, network, node, oneSilent, players, service, task } from "./diagram-fixture";

// Where the boxes of both diagrams lie, and what their lines say. The places
// come from what the network is made of: a player who joins moves nothing.

const words = { t: buildT(getTranslations("en")), locale: "en" };
const logical = (state: NetworkState, places = placeServices(null, state)) => logicalPicture(state, places, words);
const physical = (state: NetworkState, places = placeServices(null, state)) => physicalPicture(state, places, words);
const VIEWS = { logical, physical };

const places = (picture: Picture) => Object.fromEntries(picture.boxes.map(({ id, x, y, width, height }) => [id, { x, y, width, height }]));
const box = (picture: Picture, id: string) => {
  const found = picture.boxes.find((b) => b.id === id);
  expect(found, id).toBeDefined();
  return found!;
};
const line = (picture: Picture, id: string) => {
  const found = picture.lines.find((l) => l.id === id);
  expect(found, `${id} in ${picture.lines.map((l) => l.id).join(" ")}`).toBeDefined();
  return found!;
};
const contains = (outer: Rect, inner: Rect) =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
const overlap = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** The network with other numbers everywhere a number of players is. */
function busier(state: NetworkState): NetworkState {
  return {
    ...state,
    services: state.services.map((s) => ({ ...s, players: s.players === null ? null : s.players + 17 })),
    players: [...(state.players ?? []), ...players(17, "Proxy-1", "Survival-1")],
  };
}

const STATES: Record<string, NetworkState> = {
  small: network(),
  large: largeNetwork(),
  "as large as a state can be": fullNetwork(),
  "without a proxy": network({ tasks: [task("Lobby")], services: [service("Lobby-1")] }),
  "with nothing in it": network({ tasks: [], services: [], players: [] }),
  "with a static service CloudNet let go of": letGo(),
  "with services on an unknown node": network({ services: [service("Lobby-1", { nodeId: null, cloudnetNode: "Node-9" })] }),
};

describe.each(Object.entries(VIEWS))("the %s view", (_, view) => {
  it.each(Object.entries(STATES))("of a network %s: moves nothing when players come", (_name, state) => {
    expect(places(view(busier(state)))).toEqual(places(view(state)));
  });

  it.each(Object.entries(STATES))("of a network %s: has each id once, and every line ends at boxes", (_name, state) => {
    const picture = view(state);
    const ids = picture.boxes.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(picture.lines.map((l) => l.id)).size).toBe(picture.lines.length);
    for (const l of picture.lines) {
      expect(ids).toContain(l.from);
      expect(ids).toContain(l.to);
      expect(l.path).not.toMatch(/NaN|undefined|Infinity/);
    }
  });

  it.each(Object.entries(STATES))("of a network %s: no box covers another one beside it", (_name, state) => {
    const { boxes } = view(state);
    const small = boxes.filter((b) => b.kind === "cell" || b.kind === "proxy" || b.kind === "players");
    const large = boxes.filter((b) => b.kind === "task" || b.kind === "machine");
    for (const list of [small, large]) {
      list.forEach((a, i) => list.slice(i + 1).forEach((b) => expect(overlap(a, b), `${a.id} and ${b.id}`).toBe(false)));
    }
  });

  it.each(Object.entries(STATES))("of a network %s: has boxes of whole pixels, as a browser measures them", (_name, state) => {
    for (const { id, width, height } of view(state).boxes) expect([width, height].every(Number.isInteger), id).toBe(true);
  });

  it("puts every box into the same place for the same network, in whatever order it was read", () => {
    const state = network();
    const turned = { ...state, services: [...state.services].reverse(), tasks: [...state.tasks].reverse(), nodes: [...state.nodes].reverse() };
    expect(places(view(turned))).toEqual(places(view(state)));
  });

  it("keeps a large network to what can be read: folded, with nobody lost", () => {
    const picture = view(largeNetwork());
    expect(picture.boxes.length).toBeLessThan(170);
    expect(picture.lines.length).toBeLessThan(60);
    const drawn = picture.boxes.filter((b) => b.id.startsWith("service:")).length;
    const folded = picture.boxes.filter((b) => b.id.startsWith("more:")).reduce((sum, b) => sum + Number(/\d+/.exec(b.title)![0]), 0);
    expect(drawn + folded).toBe(200);
  });

  it("greys out what is on a node that is away, and says since when", () => {
    const since = new Date(2026, 0, 2, 14, 5).getTime();
    const away = network({ nodes: [node(NODE_1, "vm-1"), node(NODE_2, "vm-2", { connected: false, disconnectedSince: since })] });
    const picture = view(away);
    expect(box(picture, "service:BedWars-1")).toMatchObject({ old: true, label: expect.stringContaining("Disconnected since 01/02/2026") });
    expect(box(picture, "service:Lobby-1").old).toBe(false);
  });

  it("greys out what is on a node whose CloudNet does not answer, though its runner is connected", () => {
    const picture = view(oneSilent());
    expect(box(picture, "service:BedWars-1")).toMatchObject({
      old: true,
      label: expect.stringContaining("Connected, but its CloudNet is down or cut off"),
    });
    expect(box(picture, "service:Lobby-1").old).toBe(false);
  });

  it("greys out a static service that CloudNet let go of", () => {
    const picture = view(letGo());
    expect(box(picture, "service:Survival-2")).toMatchObject({ old: true, tone: "stopped", lines: ["Stopped"] });
    expect(box(picture, "service:Survival-1").old).toBe(false);
  });

  it("greys out everything while nobody answers", () => {
    const picture = view(network({ stale: true }));
    expect(picture.boxes.filter((b) => b.id.startsWith("service:")).every((b) => b.old)).toBe(true);
    expect(picture.lines.filter((l) => !l.id.startsWith("cluster:")).every((l) => l.look === "away")).toBe(true);
  });

  it("has no numbers without the Bridge module", () => {
    const state = network({ bridge: false, players: null, services: network().services.map((s) => ({ ...s, players: null, maxPlayers: null })) });
    const picture = view(state);
    expect(picture.lines.filter((l) => !l.id.startsWith("cluster:")).every((l) => l.text === undefined && l.look === "idle")).toBe(true);
    expect(box(picture, "players").lines).toEqual(["Number not known"]);
    expect(box(picture, "service:Lobby-1").lines).toEqual(["Running"]);
  });
});

describe("the view of the game modes", () => {
  it("goes from the players over the proxy to the game modes, each with its servers in it", () => {
    const picture = logical(network());
    const top = (id: string) => box(picture, id).y;
    expect(top("players")).toBeLessThan(top("service:Proxy-1"));
    expect(top("service:Proxy-1")).toBeLessThan(top("task:Lobby"));
    expect(contains(box(picture, "task:BedWars"), box(picture, "service:BedWars-1"))).toBe(true);
    expect(contains(box(picture, "task:BedWars"), box(picture, "service:BedWars-2"))).toBe(true);
    expect(contains(box(picture, "task:Lobby"), box(picture, "service:BedWars-1"))).toBe(false);
  });

  it("says of a game mode whether it is static, and its minimum", () => {
    const picture = logical(network());
    expect(box(picture, "task:BedWars").lines).toEqual(["rotating · min. 2"]);
    expect(box(picture, "task:Survival").lines).toEqual(["static · min. 1"]);
  });

  it("says of a server how full it is and what it does, also in words for a screen reader", () => {
    const picture = logical(network());
    expect(box(picture, "service:Lobby-1")).toMatchObject({ title: "Lobby-1", lines: ["12 / 50 · Running"], tone: "running" });
    expect(box(picture, "service:BedWars-1")).toMatchObject({ lines: ["0 / 50 · Round running"], tone: "inRound" });
    expect(box(picture, "service:BedWars-2")).toMatchObject({ lines: ["Starting…"], tone: "starting" });
    expect(box(picture, "service:Lobby-1").label).toBe("Lobby-1, Lobby, Running, 12 players, vm-1");
  });

  it("says of a server that ends that it does, not that it starts", () => {
    const state = network();
    const ending = { ...state, services: state.services.map((s) => (s.name === "Lobby-1" ? { ...s, phase: "stopping" as const, players: null } : s)) };
    expect(box(logical(ending), "service:Lobby-1")).toMatchObject({ lines: ["Stopping…"], tone: "stopping" });
  });

  it("draws a line as thick as its players are many", () => {
    const picture = logical(network());
    const lobby = line(picture, "service:Proxy-1>task:Lobby");
    const survival = line(picture, "service:Proxy-1>task:Survival");
    expect(lobby).toMatchObject({ look: "live", text: { value: "12" } });
    expect(survival).toMatchObject({ look: "live", text: { value: "9" } });
    expect(lobby.width).toBeGreaterThan(survival.width);
    expect(line(picture, "players>service:Proxy-1").width).toBeGreaterThan(lobby.width);
    const idle = line(picture, "service:Proxy-1>task:BedWars");
    expect(idle.look).toBe("idle");
    expect(idle.text).toBeUndefined();
  });

  it("moves no other game mode when a server starts or stops", () => {
    const state = network();
    const before = placeServices(null, state);
    const more = { ...state, services: [...state.services, service("BedWars-3"), service("BedWars-4")] };
    const a = logical(state, before);
    const b = logical(more, placeServices(before, more));
    for (const id of ["players", "service:Proxy-1", "task:Lobby", "task:Survival", "service:Lobby-1", "service:BedWars-1", "service:BedWars-2"]) {
      expect(places(b)[id], id).toEqual(places(a)[id]);
    }
    const { x, y, width } = box(a, "task:BedWars");
    expect(box(b, "task:BedWars")).toMatchObject({ x, y, width });
  });

  it("keeps the room for the minimum, so that a restart does not change the box", () => {
    const state = network();
    const less = { ...state, services: state.services.filter((s) => s.name !== "BedWars-2") };
    expect(box(logical(less), "task:BedWars").height).toBe(box(logical(state), "task:BedWars").height);
  });

  it("keeps the place of the proxies while none runs, and says so", () => {
    const state = network();
    const without = { ...state, services: state.services.filter((s) => s.kind !== "proxy") };
    const picture = logical(without);
    expect(box(picture, "task:Proxy")).toMatchObject({ kind: "proxy", lines: ["None is running"] });
    expect(box(picture, "task:Lobby").y).toBe(box(logical(state), "task:Lobby").y);
  });

  it("draws several proxies with their own lines, and more than four in one box", () => {
    const proxies = (count: number) => Array.from({ length: count }, (_, i) => service(`Proxy-${i + 1}`, { kind: "proxy", players: 1 }));
    const two = logical(network({ services: [...proxies(2), service("Lobby-1")], players: [...players(1, "Proxy-1", "Lobby-1"), ...players(2, "Proxy-2", "Lobby-1")] }));
    expect(line(two, "service:Proxy-1>task:Lobby").text?.value).toBe("1");
    expect(line(two, "service:Proxy-2>task:Lobby").text?.value).toBe("2");
    expect(line(two, "service:Proxy-1>task:Lobby").text!.x).not.toBe(line(two, "service:Proxy-2>task:Lobby").text!.x);
    const five = logical(network({ services: [...proxies(5), service("Lobby-1")] }));
    expect(contains(box(five, "proxies"), box(five, "service:Proxy-5"))).toBe(true);
    expect(line(five, "proxies>task:Lobby")).toBeDefined();
  });

  it("puts many game modes into several rows, with one line that parts above each", () => {
    const picture = logical(largeNetwork());
    const rows = new Set(picture.boxes.filter((b) => b.id.startsWith("task:Mode")).map((b) => b.y));
    expect(rows.size).toBe(3);
    const down = line(picture, "joint:0>joint:1");
    expect(down.look).toBe("live");
    // It goes through a gap that no box reaches into.
    for (const b of picture.boxes.filter((one) => one.kind === "task" && one.id !== "proxies")) expect(b.x < 0 && b.x + b.width > 0, b.id).toBe(false);
  });
});

describe("the view of the game modes, for hundreds of them", () => {
  const state = fullNetwork();
  const picture = logical(state);

  it("draws the first ones, and one box for the others", () => {
    expect(picture.boxes.length).toBeLessThan(250);
    expect(picture.lines.length).toBeLessThan(60);
    const modes = picture.boxes.filter((b) => b.id.startsWith("task:Mode"));
    expect(box(picture, "modes")).toMatchObject({ title: `+ ${499 - modes.length} more game modes`, opens: "modes" });
  });

  it("loses no player: the box for the others has a line with theirs", () => {
    const arriving = picture.lines.filter((l) => l.to === "modes" || l.to.startsWith("task:Mode"));
    expect(arriving.reduce((sum, l) => sum + Number(l.text?.value ?? 0), 0)).toBe(500);
  });

  it("groups the proxies' tasks too when there are many, also while none of them runs", () => {
    const tasks = Array.from({ length: 300 }, (_, i) => task(`Proxy${i}`, { kind: "proxy" }));
    expect(logical(network({ tasks, services: [], players: [] })).boxes.length).toBeLessThan(5);
  });
});

describe("the view of the nodes, for many of them", () => {
  const picture = physical(fullNetwork());

  it("has every machine, with few cells, and only the busiest lines between them", () => {
    expect(picture.boxes.filter((b) => b.kind === "machine")).toHaveLength(64);
    expect(picture.boxes.length).toBeLessThan(800);
    const between = picture.lines.filter((l) => l.to.startsWith("frame:"));
    expect(between.length).toBeGreaterThan(0);
    expect(between.length).toBeLessThanOrEqual(60);
    expect(between.every((l) => l.look === "live")).toBe(true);
    // Each to its neighbours, not each to each.
    expect(picture.lines.filter((l) => l.id.startsWith("cluster:"))).toHaveLength(2 * 8 * 7);
  });

  it("puts the services of any number of unknown nodes into a few boxes", () => {
    const services = Array.from({ length: 500 }, (_, i) => service(`Lobby-${i + 1}`, { nodeId: null, cloudnetNode: `Node-${i}` }));
    const unknown = physical(network({ services }));
    expect(unknown.boxes.filter((b) => b.kind === "machine").length).toBeLessThan(12);
    const drawn = unknown.boxes.filter((b) => b.id.startsWith("service:")).length;
    const folded = unknown.boxes.filter((b) => b.id.startsWith("more:")).reduce((sum, b) => sum + Number(/\d+/.exec(b.title)![0]), 0);
    expect(drawn + folded).toBe(500);
  });
});

describe("the view of the nodes", () => {
  it("has each machine with its load and what runs on it", () => {
    const picture = physical(network());
    const one = box(picture, `machine:${NODE_1}`);
    expect(one).toMatchObject({ title: "vm-1", lines: ["Connected · 3 services", "Memory 6 GB of 16 GB · load 1.5 on 4 cores"] });
    for (const name of ["Proxy-1", "Lobby-1", "Survival-1"]) expect(contains(one, box(picture, `service:${name}`))).toBe(true);
    expect(contains(box(picture, `machine:${NODE_2}`), box(picture, "service:BedWars-1"))).toBe(true);
  });

  it("draws a proxy's lines to the servers of its own machine and of the others", () => {
    const state = network({ players: [...players(12, "Proxy-1", "Lobby-1"), ...players(5, "Proxy-1", "BedWars-1")] });
    const picture = physical(state);
    expect(line(picture, `service:Proxy-1>frame:${NODE_1}`)).toMatchObject({ look: "live", text: { value: "12" } });
    expect(line(picture, `service:Proxy-1>frame:${NODE_2}`)).toMatchObject({ look: "live", text: { value: "5" } });
    expect(line(picture, `players>machine:${NODE_1}`).look).toBe("live");
    expect(picture.lines.some((l) => l.id === `players>machine:${NODE_2}`)).toBe(false);
  });

  it("joins two machines with a solid line only while their CloudNets are connected, whatever their runners are", () => {
    const id = `cluster:machine:${NODE_1}>machine:${NODE_2}`;
    const nodes = [node(NODE_1, "vm-1"), node(NODE_2, "vm-2", { connected: false })];
    const drawn = (["connected", "apart", "joining", "unknown"] as const).map((link) => {
      const picture = physical(network({ nodes, links: links(nodes, () => link) }));
      return [line(picture, id).look, line(picture, id).text!.value, box(picture, `machine:${NODE_1}`).label!.split(", ").at(-1)];
    });
    expect(drawn).toEqual([
      ["cluster", "Cluster", "In the cluster with vm-2"],
      ["away", "Not connected", "Not connected to vm-2"],
      ["idle", "Joining", "Not yet in the cluster with vm-2"],
      ["idle", "Not known", "Not known whether connected to vm-2"],
    ]);
    // Two nodes, and each is on its own.
    expect(physical(network({ nodes, links: [] })).lines.some((l) => l.id.startsWith("cluster:"))).toBe(false);
  });

  it.each([3, 4, 9])("has a line for every two of %i machines, and none of them runs through a machine", (count) => {
    const nodes = Array.from({ length: count }, (_, i) => node(`65f0000000000000000000c${i}`, `vm-${i + 1}`));
    const broken = nodes[1].id;
    const picture = physical(network({ nodes, services: [], links: links(nodes, (a, b) => (a === broken || b === broken ? "apart" : "connected")) }));
    const drawn = picture.lines.filter((l) => l.id.startsWith("cluster:"));
    expect(drawn).toHaveLength((count * (count - 1)) / 2);
    expect(new Set(drawn.map((l) => l.path)).size).toBe(drawn.length);
    for (const one of drawn) {
      const apart = one.id.includes(broken);
      expect([one.look, apart ? one.text?.value : "Not connected"], one.id).toEqual([apart ? "away" : "cluster", "Not connected"]);
      const points = [...one.path.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(([, x, y]) => ({ x: Number(x), y: Number(y) }));
      const ends = [box(picture, one.from), box(picture, one.to)];
      for (const [i, to] of points.slice(1).entries()) {
        const from = points[i];
        const piece = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(from.x - to.x), height: Math.abs(from.y - to.y) };
        for (const machine of picture.boxes.filter((b) => b.kind === "machine" || b.kind === "players")) {
          expect(overlap(piece, machine), `${one.id} through ${machine.id}`).toBe(false);
        }
      }
      // It begins and ends at the edge of its two.
      const at = (p: { x: number; y: number }, b: Rect) => p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
      for (const p of [points[0], points.at(-1)!]) expect(ends.some((b) => at(p, b)), one.id).toBe(true);
    }
  });

  it("does not show a node as running whose CloudNet does not answer", () => {
    expect(box(physical(oneSilent()), `machine:${NODE_2}`)).toMatchObject({ old: true, tone: "away" });
  });

  it("marks a node on the panel's own machine, and one that is drained", () => {
    const picture = physical(network({ nodes: [node(NODE_1, "vm-1", { local: true }), node(NODE_2, "vm-2", { draining: true })] }));
    expect(box(picture, `machine:${NODE_1}`).marks).toEqual(["Force mode"]);
    expect(box(picture, `machine:${NODE_2}`).marks).toEqual(["Draining"]);
  });

  it("keeps the machines where they are while the proxy restarts", () => {
    const state = network();
    const without = { ...state, services: state.services.filter((s) => s.kind !== "proxy") };
    for (const id of [`machine:${NODE_1}`, `machine:${NODE_2}`, "service:Lobby-1", "service:BedWars-1"]) {
      expect(places(physical(without))[id], id).toEqual(places(physical(state))[id]);
    }
  });
});

describe("a line", () => {
  it("grows with the players, and ends growing", () => {
    const widths = [null, 0, 1, 5, 30, 90, 5000].map(lineWidth);
    expect(widths[0]).toBe(widths[1]);
    expect([...widths].sort((a, b) => a - b)).toEqual(widths);
    expect(lineWidth(5000)).toBe(lineWidth(50_000));
  });

  it("turns its corners without going back, also where two points are one", () => {
    expect(elbow([{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 20 }, { x: 50, y: 20 }])).toBe("M0,0 L0,10 Q0,20 10,20 L50,20");
  });
});
