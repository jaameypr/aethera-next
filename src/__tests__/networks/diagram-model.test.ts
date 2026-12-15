import { describe, it, expect } from "vitest";
import {
  cellsOf,
  isEmpty,
  machinesOf,
  placeServices,
  playersBetween,
  playersByWay,
  playersOnline,
  subjectOf,
  taskBox,
  tasksOf,
} from "@/components/networks/diagram/model";
import { NODE_1, NODE_2, fullNetwork, largeNetwork, letGo, network, node, players, service, task } from "./diagram-fixture";

// A network's state as the diagrams, the list and the side panel share it.

describe("the game modes", () => {
  it("have their services by name, numbers as numbers", () => {
    const state = network({ services: [service("Lobby-10"), service("Lobby-2"), service("Lobby-1")] });
    expect(tasksOf(state).find((t) => t.name === "Lobby")?.services.map((s) => s.name)).toEqual(["Lobby-1", "Lobby-2", "Lobby-10"]);
  });

  it("count the players on their services; none without the Bridge module", () => {
    expect(tasksOf(network()).map((t) => [t.name, t.players])).toEqual([
      ["BedWars", 0],
      ["Lobby", 12],
      ["Proxy", 21],
      ["Survival", 9],
    ]);
    expect(tasksOf(network({ bridge: false })).every((t) => t.players === null)).toBe(true);
  });

  it("include one that only a service names, with its minimum not known", () => {
    const state = network({ tasks: [], services: [service("Old-1", { static: true })] });
    expect(tasksOf(state)).toMatchObject([{ name: "Old", static: true, minServices: null, services: [{ name: "Old-1" }] }]);
  });

  it("stay apart when a name is one every object has", () => {
    const state = network({ tasks: [task("__proto__"), task("constructor")], services: [service("__proto__-1")] });
    expect(tasksOf(state).map((t) => [t.name, t.services.length])).toEqual([["__proto__", 1], ["constructor", 0]]);
  });
});

describe("a static service that CloudNet let go of", () => {
  it("is shown as stopped, in its game mode and on its node where that is known", () => {
    const state = letGo();
    expect(tasksOf(state).flatMap((t) => t.services.filter((s) => s.letGo).map((s) => [t.name, s.name, s.phase, s.players]))).toEqual([
      ["Creative", "Creative-1", "stopped", null],
      ["Survival", "Survival-2", "stopped", null],
    ]);
    expect(machinesOf(state).map((m) => [m.name, m.servers.map((s) => s.name)])).toEqual([
      ["vm-1", ["Lobby-1", "Survival-1", "Survival-2"]],
      ["vm-2", ["BedWars-1", "BedWars-2"]],
    ]);
    expect(subjectOf("service:Creative-1", state)).toMatchObject({ kind: "service", service: { letGo: true } });
  });

  it("is not shown before the network was read: it may run", () => {
    expect(tasksOf({ ...letGo(), readAt: null, tasks: [], services: [] })).toEqual([]);
  });

  it("is something in the network, so that is not empty", () => {
    const nothing = network({ tasks: [], services: [], players: [] });
    expect(isEmpty(nothing)).toBe(true);
    expect(isEmpty({ ...nothing, readAt: null })).toBe(false);
    expect(isEmpty({ ...nothing, remembered: letGo().remembered })).toBe(false);
    expect(isEmpty({ ...nothing, tasks: [task("Lobby")] })).toBe(false);
  });
});

describe("the number of players", () => {
  it("is as many as are listed, or as the proxies count where the list has an end", () => {
    const state = network({ players: players(3, "Proxy-1", "Lobby-1") });
    expect(playersOnline(state)).toBe(3);
    expect(playersOnline({ ...state, playersCut: true })).toBe(21);
    expect(playersOnline({ ...state, playersCut: true, services: [service("Proxy-1", { kind: "proxy", players: 2 })] })).toBe(3);
    // Not read yet, but the proxies say how many they have.
    expect(playersOnline({ ...state, players: null })).toBe(21);
  });

  it("leaves out who was on a service that is only still known", () => {
    expect(playersOnline(network({ players: null, services: [service("Proxy-1", { kind: "proxy", players: 4 }), service("Proxy-2", { kind: "proxy", players: 5, old: true })] }))).toBe(4);
  });
});

describe("the machines", () => {
  it("have their proxies and servers, also a machine with nothing on it", () => {
    const state = network({ nodes: [...network().nodes, node("65f0000000000000000000a3", "vm-3")] });
    expect(machinesOf(state).map((m) => [m.name, m.proxies.length, m.servers.length])).toEqual([
      ["vm-1", 1, 2],
      ["vm-2", 0, 2],
      ["vm-3", 0, 0],
    ]);
  });

  it("show what runs on a node the panel does not know, under CloudNet's name for it", () => {
    const state = network({ services: [service("Lobby-1", { nodeId: null, cloudnetNode: "Node-9" })] });
    expect(machinesOf(state).at(-1)).toMatchObject({ id: "cloudnet:Node-9", name: "Node-9", node: null, servers: [{ name: "Lobby-1" }] });
  });
});

describe("the players between a proxy and a server", () => {
  const state = network({
    services: [service("Proxy-1", { kind: "proxy" }), service("Proxy-2", { kind: "proxy" }), service("Lobby-1")],
    players: [...players(3, "Proxy-1", "Lobby-1"), ...players(2, "Proxy-2", "Lobby-1"), ...players(4, "Proxy-1", null)],
  });
  const [one, two, lobby] = state.services;

  it("are those who came in there and are on it", () => {
    expect(playersBetween(state, [one], [lobby])).toBe(3);
    expect(playersBetween(state, [two], [lobby])).toBe(2);
    expect(playersBetween(state, [one, two], [lobby])).toBe(5);
  });

  it("are the same when all ways are counted at once", () => {
    const large = largeNetwork();
    const proxies = large.services.filter((s) => s.kind === "proxy");
    const modes = tasksOf(large).filter((t) => t.kind === "server");
    const way = playersByWay(
      large,
      new Map(proxies.map((p) => [p.name, p.name])),
      new Map(modes.flatMap((mode) => mode.services.map((s) => [s.name, mode.name] as const))),
    );
    for (const proxy of proxies) {
      for (const mode of modes) expect(way(proxy.name, mode.name)).toBe(playersBetween(large, [proxy], mode.services));
    }
    expect(playersByWay({ ...large, players: null }, new Map(), new Map())("Proxy-1", "Mode1")).toBeNull();
  });

  it("are not known without the Bridge module", () => {
    expect(playersBetween({ ...state, players: null }, [one], [lobby])).toBeNull();
    expect(playersOnline({ ...state, players: null, bridge: false })).toBeNull();
  });
});

describe("the cells of the services", () => {
  const modes = (names: string[]) => network({ services: names.map((name) => service(name)) });
  const cells = (places: ReturnType<typeof placeServices>) => Object.fromEntries(places.get(taskBox("Lobby")) ?? []);

  it("start in the order of the names", () => {
    expect(cells(placeServices(null, modes(["Lobby-2", "Lobby-1", "Lobby-3"])))).toEqual({ "Lobby-1": 0, "Lobby-2": 1, "Lobby-3": 2 });
  });

  it("stay when another service goes, and a new one takes the free cell", () => {
    const first = placeServices(null, modes(["Lobby-1", "Lobby-2", "Lobby-3"]));
    const second = placeServices(first, modes(["Lobby-2", "Lobby-3"]));
    expect(cells(second)).toEqual({ "Lobby-2": 1, "Lobby-3": 2 });
    expect(cells(placeServices(second, modes(["Lobby-2", "Lobby-3", "Lobby-4"])))).toEqual({ "Lobby-4": 0, "Lobby-2": 1, "Lobby-3": 2 });
  });

  it("move up one that was not drawn, as soon as there is room", () => {
    const names = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Lobby-${from + i}`);
    const full = placeServices(null, modes(names(1, 10)));
    const less = placeServices(full, modes(names(3, 10)));
    const { shown, folded } = cellsOf(tasksOf(modes(names(3, 10))).find((t) => t.name === "Lobby")!.services, less.get(taskBox("Lobby")), 8);
    expect(folded).toEqual([]);
    expect(shown.map((s) => s.cell)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(cells(less)["Lobby-3"]).toBe(2);
  });

  it("fold what does not fit into the last one, and lose nobody", () => {
    const state = largeNetwork();
    const mode = tasksOf(state).find((t) => t.name === "Mode1")!;
    const { shown, folded, used } = cellsOf(mode.services, placeServices(null, state).get(taskBox("Mode1")), 5);
    expect([shown.length, folded.length, used]).toEqual([4, 66, 5]);
    expect(new Set([...shown.map((s) => s.service.name), ...folded.map((s) => s.name)]).size).toBe(70);
  });
});

describe("what is open in the side panel", () => {
  it("is found by its id, with whatever is in the name", () => {
    const state = network({ services: [service("a:b-1", { task: "a:b" })], tasks: [task("a:b")] });
    expect(subjectOf("service:a:b-1", state)).toMatchObject({ kind: "service", service: { name: "a:b-1" } });
    expect(subjectOf("task:a:b", state)).toMatchObject({ kind: "task", task: { name: "a:b" } });
    expect(subjectOf(`machine:${NODE_2}`, state)).toMatchObject({ kind: "machine", machine: { name: "vm-2" } });
    expect(subjectOf("players", state)).toEqual({ kind: "players" });
  });

  it("is the list of the game modes that are not drawn, while there are any", () => {
    const subject = subjectOf("modes", fullNetwork());
    expect(subject?.kind).toBe("modes");
    const names = subject?.kind === "modes" ? subject.tasks.map((t) => t.name) : [];
    expect(names).toContain("Mode499");
    expect(names).not.toContain("Mode1");
    expect(names).not.toContain("Proxy");
    expect(subjectOf("modes", network())).toBeNull();
  });

  it("is nothing once it is gone", () => {
    expect(subjectOf("service:Gone-1", network())).toBeNull();
    expect(subjectOf(`machine:${NODE_1}`, network({ nodes: [], services: [] }))).toBeNull();
    expect(subjectOf("other", network())).toBeNull();
  });
});
