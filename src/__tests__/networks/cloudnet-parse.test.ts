import { describe, it, expect } from "vitest";
import {
  bridgeSpeaks,
  CLUSTER_NODES_MAX,
  parseClusterNodes,
  parsePlayers,
  parseServices,
  parseTasks,
  PLAYERS_MAX,
  SERVICES_MAX,
  TASKS_MAX,
} from "@/lib/networks/cloudnet-parse";
import recorded from "./fixtures/cloudnet-rc17.json";
import { PLAYER_IP, playerUuid, saidNode, saidPlayer, saidService, saidTask, SECRET, serviceId, serviceUuid } from "./cloudnet-samples";

// `recorded`: answers of a real CloudNet 4.0.0-RC17 with module-rest 0.5.1
// (all but two of each process's threads and each node's modules cut).
//
// What CloudNet says is read tolerantly: a field that is missing or odd
// costs that value and never the rest, counts and lengths are capped, texts
// are plain, and nothing but the fields of the panel's own shape comes out.

type Obj = Record<string, unknown>;
const one = (service: unknown, bridge = true) => {
  const found = parseServices({ services: [service] }, bridge);
  expect(found).toHaveLength(1);
  return found![0];
};
/** The sample with fields changed below `path`. */
function changed(service: Obj, path: string[], value: unknown): Obj {
  const copy = structuredClone(service);
  let at = copy;
  for (const step of path.slice(0, -1)) at = at[step] as Obj;
  if (value === undefined) delete at[path.at(-1)!];
  else at[path.at(-1)!] = value;
  return copy;
}

describe("what a real CloudNet said", () => {
  // By <task>-<lifecycle>-<connected>-<Online>-<State>, in the order a service goes through them.
  it.each([
    ["Lobby-PREPARED-False-None-None", "starting"],
    ["Lobby-RUNNING-False-None-None", "starting"],
    ["Lobby-RUNNING-True-None-None", "starting"],
    ["Lobby-RUNNING-True-True-LOBBY", "running"],
    ["Lobby-RUNNING-True-True-WARTEN", "running"],
    ["Lobby-RUNNING-True-True-INGAME", "inRound"],
    ["Lobby-ingame", "inRound"],
    // Its connection is closed, and its process still there: it saves and ends.
    ["Lobby-RUNNING-False-True-LOBBY", "stopping"],
    ["Proxy-PREPARED-False-None-None", "starting"],
    ["Proxy-RUNNING-True-True-LOBBY", "running"],
    // Its process is gone too. It is made new each time, so it was online in this run.
    ["Proxy-RUNNING-False-True-LOBBY", "stopping"],
    // Kept when it stops: made and not started, or stopped, with what it said last.
    ["Survival-PREPARED-False-None-None", "stopped"],
    ["Survival-PREPARED-False-True-LOBBY", "stopped"],
    ["Survival-stopped", "stopped"],
    ["Survival-PREPARED-True-None-None", "starting"],
    ["Survival-RUNNING-False-None-None", "starting"],
    ["Survival-RUNNING-False-True-LOBBY", "starting"],
    ["Survival-RUNNING-True-None-None", "starting"],
    ["Survival-RUNNING-True-True-LOBBY", "running"],
  ] as const)("%s is %s", (sample, phase) => {
    const service = one(recorded.services[sample]);
    expect(service.phase).toBe(phase);
    // What it said in its last run is not told as if it were now.
    if (phase !== "running" && phase !== "inRound") expect(service).toMatchObject({ players: null, maxPlayers: null, motd: null });
  });

  it.each([
    ["Proxy-without-bridge", "running"],
    ["Survival-without-bridge", "running"],
    ["Lobby-RUNNING-False-None-None", "starting"],
    ["Survival-PREPARED-False-None-None", "stopped"],
  ] as const)("%s is %s without the Bridge module", (sample, phase) => {
    expect(one(recorded.services[sample], false)).toMatchObject({ phase, players: null, cpuPercent: null, memory: null });
  });

  it("is a network of a proxy, a static and a rotating server, with a player on one of them", () => {
    const services = parseServices(recorded.withPlayer, true)!;
    expect(services.map((s) => [s.name, s.kind, s.static, s.phase, s.players, s.cloudnetNode])).toEqual([
      ["Lobby-1", "server", false, "running", 1, "Node-X9FN"],
      ["Proxy-1", "proxy", false, "running", 1, "Node-X9FN"],
      ["Survival-1", "server", true, "running", 0, "Node-X9FN"],
    ]);
    expect(services[1]).toMatchObject({ motd: "A Velocity Server", maxPlayers: 500, port: 25565, cpuPercent: 0.2, memory: { usedBytes: 58_953_240, maxBytes: 134_217_728 } });
    expect(parseTasks(recorded.tasks)).toEqual([
      { name: "Lobby", kind: "server", static: false, minServices: expect.any(Number), maintenance: false, groups: ["Games", "Lobby"] },
      { name: "Proxy", kind: "proxy", static: false, minServices: expect.any(Number), maintenance: false, groups: ["Proxy"] },
      { name: "Survival", kind: "server", static: true, minServices: expect.any(Number), maintenance: false, groups: ["Survival"] },
    ]);
    expect(parseClusterNodes(recorded.cluster)).toEqual([{ cloudnetNode: "Node-X9FN", draining: false, self: true }]);
    const read = parsePlayers(recorded.players)!;
    expect(read.players).toEqual([
      { uniqueId: "fd30f2e7-89a9-309a-abc1-6fbacd8e0513", name: "SpikeBot", proxy: "Proxy-1", server: "Lobby-1", onlineSince: 1_797_350_239_176 },
    ]);
    // The address the player came from.
    expect(JSON.stringify(recorded.players)).toContain("172.31.240.30");
    expect(JSON.stringify(read)).not.toContain("172.31.240.30");
  });
});

describe("a service", () => {
  it("is read whole", () => {
    expect(one(saidService("Lobby", { number: 2, port: 45001 }))).toEqual({
      name: "Lobby-2",
      task: "Lobby",
      uniqueId: serviceUuid(5002),
      kind: "server",
      static: false,
      cloudnetNode: "Node-1",
      phase: "running",
      players: 2,
      maxPlayers: 20,
      motd: "A Minecraft Server",
      startedAt: 1_797_000_005_000,
      cpuPercent: 12.3,
      memory: { usedBytes: 134_217_728, maxBytes: 536_870_912 },
      port: 45001,
      autoDelete: true,
    });
  });

  it("gives away nothing of its configuration: no variable, option, address or download", () => {
    const text = JSON.stringify(parseServices({ services: [saidService("Lobby")] }, true));
    for (const hidden of [SECRET, "10.1.2.3", "DB_PASSWORD", "example.com"]) expect(text).not.toContain(hidden);
  });

  it("is a proxy by what its environment says, else by its name", () => {
    expect(one(saidService("Proxy", { environment: "VELOCITY" })).kind).toBe("proxy");
    const named = saidService("Proxy", { environment: "VELOCITY" });
    expect(one(changed(named, ["configuration", "serviceId", "environment"], undefined)).kind).toBe("proxy");
    const custom = changed(named, ["configuration", "serviceId", "environmentName"], "MY_PROXY");
    expect(one(changed(custom, ["configuration", "serviceId", "environment", "name"], "MY_PROXY")).kind).toBe("proxy");
    expect(one(saidService("Lobby")).kind).toBe("server");
  });

  it.each([
    ["no process snapshot", ["processSnapshot"], undefined, { cpuPercent: null, memory: null }],
    ["a CPU of -1", ["processSnapshot", "cpuUsage"], -1, { cpuPercent: null }],
    ["a CPU that is a text", ["processSnapshot", "cpuUsage"], "0.5", { cpuPercent: null }],
    ["no heap limit", ["processSnapshot", "maxHeapMemory"], -1, { memory: null }],
    ["one that is kept when it stops", ["configuration", "autoDeleteOnStop"], false, { autoDelete: false }],
    ["no word on whether it is kept", ["configuration", "autoDeleteOnStop"], "yes", { autoDelete: null }],
    ["no configured port", ["configuration", "port"], undefined, { port: 44955 }],
    ["a port past the last", ["configuration", "port"], 70000, { port: 44955 }],
    ["no properties", ["properties"], undefined, { players: null, maxPlayers: null, motd: null, phase: "starting" }],
    ["properties that are a list", ["properties"], [1], { players: null, phase: "starting" }],
    ["a player count below 0", ["properties", "Online-Count"], -3, { players: null, maxPlayers: 20 }],
    ["no player limit (-1)", ["properties", "Max-Players"], -1, { players: 2, maxPlayers: null }],
    ["no time it connected at", ["connectedTime"], undefined, { startedAt: null, phase: "running" }],
    ["no node", ["configuration", "serviceId", "nodeUniqueId"], null, { cloudnetNode: "" }],
    ["an odd static flag", ["configuration", "staticService"], "true", { static: false }],
  ])("with %s loses that value only", (_what, path, value, expected) => {
    const got = one(changed(saidService("Lobby"), path as string[], value));
    expect(got).toMatchObject({ name: "Lobby-1", ...expected });
  });

  it("is left out when it cannot be named, and the others stay", () => {
    const odd = [
      null,
      7,
      "Lobby-9",
      {},
      changed(saidService("Lobby"), ["configuration"], undefined),
      changed(saidService("Lobby"), ["configuration", "serviceId", "taskName"], "<b>x</b>"),
      changed(saidService("Lobby"), ["configuration", "serviceId", "taskServiceId"], "1"),
      changed(saidService("Lobby"), ["configuration", "serviceId", "uniqueId"], "not-a-uuid"),
      changed(saidService("Lobby"), ["configuration", "serviceId", "nameSplitter"], "/../"),
      saidService("Gone", { lifeCycle: "DELETED" }),
    ];
    expect(parseServices({ services: [...odd, saidService("Lobby")] }, true)!.map((s) => s.name)).toEqual(["Lobby-1"]);
  });

  it("is listed by name, as people count", () => {
    const list = [10, 2, 1].map((number) => saidService("Lobby", { number }));
    expect(parseServices({ services: list }, true)!.map((s) => s.name)).toEqual(["Lobby-1", "Lobby-2", "Lobby-10"]);
  });

  it("has a Motd that is one plain line of a bounded length", () => {
    const motd = (text: unknown) => one(changed(saidService("Lobby"), ["properties", "Motd"], text)).motd;
    expect(motd("§aGreen §lbold\nsecond\u001b[31m line\u202e")).toBe("Green bold second line");
    expect(motd("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
    expect(motd("x".repeat(5000))).toHaveLength(256);
    expect(motd("   ")).toBeNull();
    expect(motd({ text: "x" })).toBeNull();
  });
});

describe("the phase of a service", () => {
  const says = (over: Obj) => ({ Online: true, State: "LOBBY", Motd: "Hello", Extra: "", ...over });
  const phase = (o: Parameters<typeof saidService>[1], bridge = true) => one(saidService("Game", o), bridge).phase;

  it("is starting until it is online", () => {
    expect(phase({ lifeCycle: "RUNNING", properties: {} })).toBe("starting");
    expect(phase({ lifeCycle: "RUNNING", properties: says({ Online: false }) })).toBe("starting");
    expect(phase({ lifeCycle: "RUNNING", properties: says({}) })).toBe("running");
  });

  it("is not online by what it said before it was stopped and started again", () => {
    const kept = { isStatic: true, autoDeleteOnStop: false };
    expect(phase({ ...kept, lifeCycle: "RUNNING", connectedTime: -1, pid: -1, properties: says({}) })).toBe("starting");
    expect(phase({ lifeCycle: "RUNNING", pid: -1, properties: says({}) })).toBe("starting");
  });

  it("is stopping once its connection is closed and its process is still there, also with no Bridge module's word", () => {
    const gone = { lifeCycle: "RUNNING", connectedTime: -1, pid: 4242 };
    expect(one(saidService("Game", { ...gone, properties: says({ "Online-Count": 3 }) }))).toMatchObject({ phase: "stopping", players: null, motd: null, startedAt: null });
    expect(phase({ ...gone, properties: says({ State: "INGAME" }) })).toBe("stopping");
    expect(phase({ ...gone, environment: "VELOCITY" })).toBe("stopping");
    expect(phase({ ...gone, properties: {} }, false)).toBe("stopping");
  });

  it("is stopping without a process too for one made new each time that was online: it can have said so in this run only", () => {
    const gone = { lifeCycle: "RUNNING", connectedTime: -1, pid: -1 };
    expect(phase({ ...gone, properties: says({}) })).toBe("stopping");
    expect(phase({ ...gone, properties: says({ Online: false }) })).toBe("starting");
    expect(phase({ ...gone, properties: {} })).toBe("starting");
  });

  it.each([
    ["State", "INGAME"], ["State", "InGame_2"], ["Motd", "The round is running"], ["Extra", "now PLAYING"],
  ])("is a round when its %s is %s", (field, text) => {
    expect(phase({ properties: says({ [field]: text }) })).toBe("inRound");
  });

  it("is no round before it is online, nor for a proxy, whose Motd is for everyone", () => {
    expect(phase({ properties: says({ Online: false, State: "INGAME" }) })).toBe("starting");
    expect(phase({ environment: "VELOCITY", properties: says({ Motd: "Now running 1.21" }) })).toBe("running");
  });

  it("is its lifecycle alone without the Bridge module: no round, no players", () => {
    const service = one(saidService("Game", { properties: says({ State: "INGAME", "Online-Count": 3 }) }), false);
    expect(service).toMatchObject({ phase: "running", players: null, maxPlayers: null, motd: null });
    expect(phase({ lifeCycle: "PREPARED", pid: -1, connectedTime: -1, properties: {} }, false)).toBe("starting");
  });

  // CloudNet never publishes STOPPED: a service it keeps goes back to PREPARED.
  const prepared = { lifeCycle: "PREPARED", connectedTime: -1 };
  it("is stopped for a service that is kept, prepared and without a process, and says nothing of its last run", () => {
    for (const pid of [-1, 0]) {
      const service = one(saidService("Survival", { ...prepared, isStatic: true, autoDeleteOnStop: false, pid, properties: says({ "Online-Count": 3 }) }));
      expect(service).toMatchObject({ phase: "stopped", players: null, motd: null, startedAt: null, cpuPercent: null, memory: null });
    }
    expect(phase({ ...prepared, autoDeleteOnStop: false, pid: -1 }, false)).toBe("stopped");
  });

  it("is starting for one that is kept and has a process", () => {
    expect(phase({ ...prepared, isStatic: true, autoDeleteOnStop: false, pid: 77 })).toBe("starting");
    // Connected: its process is there and has not said its id yet.
    expect(phase({ ...prepared, connectedTime: 1_797_000_005_000, isStatic: true, autoDeleteOnStop: false, pid: -1 })).toBe("starting");
  });

  it("is starting for one that is not kept, static or not", () => {
    expect(phase({ ...prepared, pid: -1 })).toBe("starting");
    expect(phase({ ...prepared, isStatic: true, autoDeleteOnStop: true, pid: -1 })).toBe("starting");
  });

  it("goes by static where CloudNet does not say whether it keeps the service", () => {
    const of = (isStatic: boolean) =>
      one(changed(saidService("Survival", { ...prepared, isStatic, pid: -1 }), ["configuration", "autoDeleteOnStop"], undefined)).phase;
    expect([of(true), of(false)]).toEqual(["stopped", "starting"]);
  });

  it.each([[undefined], [null], ["-1"], [-1.5], [Number.NaN]])("is not stopped for a pid that is not known (%s)", (pid) => {
    const service = saidService("Survival", { ...prepared, isStatic: true, autoDeleteOnStop: false });
    expect(one(changed(service, ["processSnapshot", "pid"], pid)).phase).toBe("starting");
  });

  it("goes by the connection for a lifecycle the panel does not know", () => {
    expect(phase({ lifeCycle: "PAUSED" })).toBe("running");
    expect(phase({ lifeCycle: "PAUSED", connectedTime: -1 })).toBe("stopped");
    expect(phase({ lifeCycle: "STOPPED" })).toBe("stopped");
  });
});

describe("a task", () => {
  it("is read whole, and gives away nothing else", () => {
    const tasks = parseTasks({ tasks: [saidTask("Lobby", { staticServices: true, minServiceCount: 2, maintenance: true, groups: ["b", "a"] })] });
    expect(tasks).toEqual([{ name: "Lobby", kind: "server", static: true, minServices: 2, maintenance: true, groups: ["a", "b"] }]);
  });

  it("loses only what is odd", () => {
    const proxy = { environment: "VELOCITY" };
    const list = [
      { name: "Bare" },
      saidTask("Proxy", { processConfiguration: proxy, minServiceCount: -1, groups: ["ok", 7, "<b>"] }),
      { name: "not a name" },
      null,
    ];
    expect(parseTasks({ tasks: list })).toEqual([
      { name: "Bare", kind: "server", static: false, minServices: 0, maintenance: false, groups: [] },
      { name: "Proxy", kind: "proxy", static: false, minServices: 0, maintenance: false, groups: ["ok"] },
    ]);
  });
});

describe("the nodes of the cluster", () => {
  it("are read with who answered and who is draining, and no address", () => {
    const nodes = parseClusterNodes({ nodes: [saidNode("Node-1", { self: true }), saidNode("Node-2", { drain: true }), saidNode("Node-3", { away: true }), {}] });
    expect(nodes).toEqual([
      { cloudnetNode: "Node-1", draining: false, self: true },
      { cloudnetNode: "Node-2", draining: true, self: false },
      { cloudnetNode: "Node-3", draining: null, self: false },
    ]);
  });
});

describe("the players online", () => {
  const proxy = serviceId("Proxy", { environment: "VELOCITY" });
  const lobby = serviceId("Lobby");

  it("are read with their proxy and server, and without their address", () => {
    const read = parsePlayers({ onlinePlayers: [saidPlayer(1, "Steve", proxy, lobby)] });
    expect(read).toEqual({
      players: [{ uniqueId: playerUuid(1), name: "Steve", proxy: "Proxy-1", server: "Lobby-1", onlineSince: 1_797_000_100_000 }],
      entries: 1,
    });
    expect(JSON.stringify(read)).not.toContain(PLAYER_IP);
  });

  it("are on no server while they log in, and came through no proxy where there is none", () => {
    expect(parsePlayers({ onlinePlayers: [saidPlayer(1, "Steve", proxy, proxy)] })!.players[0]).toMatchObject({ proxy: "Proxy-1", server: null });
    expect(parsePlayers({ onlinePlayers: [saidPlayer(1, "Steve", proxy, null)] })!.players[0]).toMatchObject({ server: null });
    expect(parsePlayers({ onlinePlayers: [saidPlayer(1, "Steve", lobby, lobby)] })!.players[0]).toMatchObject({ proxy: null, server: "Lobby-1" });
  });

  it("have plain names, and are left out without an id; each still counts as an entry of the page", () => {
    const list = [
      saidPlayer(1, "Ste\u001b[31mve\u202e", proxy, lobby),
      changed(saidPlayer(2, "Alex", proxy, lobby), ["networkPlayerProxyInfo", "uniqueId"], "x"),
      null,
    ];
    const read = parsePlayers({ onlinePlayers: list })!;
    expect([read.players.map((p) => p.name), read.entries]).toEqual([["Steve"], 3]);
  });
});

describe("an answer", () => {
  it("without its list is none", () => {
    for (const answer of [null, undefined, 7, "x", [], {}, { services: {} }, { services: null }]) {
      expect(parseServices(answer, true)).toBeNull();
      expect(parseTasks(answer)).toBeNull();
      expect(parseClusterNodes(answer)).toBeNull();
      expect(parsePlayers(answer)).toBeNull();
    }
  });

  it("is read up to a number of entries", () => {
    const many = <T>(count: number, of: (n: number) => T) => Array.from({ length: count }, (_, n) => of(n + 1));
    expect(parseServices({ services: many(SERVICES_MAX + 5, (number) => saidService("Lobby", { number })) }, true)).toHaveLength(SERVICES_MAX);
    expect(parseTasks({ tasks: many(TASKS_MAX + 5, (n) => saidTask(`T${n}`)) })).toHaveLength(TASKS_MAX);
    expect(parseClusterNodes({ nodes: many(CLUSTER_NODES_MAX + 5, (n) => saidNode(`N${n}`)) })).toHaveLength(CLUSTER_NODES_MAX);
    const id = serviceId("Lobby");
    expect(parsePlayers({ onlinePlayers: many(PLAYERS_MAX + 5, (n) => saidPlayer(n, `P${n}`, id, id)) })!.players).toHaveLength(PLAYERS_MAX);
    expect(parseTasks({ tasks: [saidTask("T", { groups: many(99, (n) => `g${n}`) })] })![0].groups).toHaveLength(32);
  });

  it("shows whether the Bridge module's plugin speaks in it", () => {
    expect(bridgeSpeaks({ services: [saidService("Lobby", { properties: {} })] })).toBe(false);
    expect(bridgeSpeaks({ services: [saidService("Lobby")] })).toBe(true);
    expect(bridgeSpeaks(null)).toBe(false);
  });
});
