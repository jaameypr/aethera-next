import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { PORT_IN_USE_STATUS } from "@/host/rules/ports";

// A start asks whether the ports the server publishes are its own: one that
// another server reserves is not taken from it (a server that came back from
// a move, and whose port was given away meanwhile). It is refused, saying
// which port, before anything is stopped; its page says so too.
//
// Servers stored before ports were reserved hold none. They start as ever:
// one that alone has its port gets it reserved, and two that share one from
// then go on sharing it, neither getting it through a save, a move that
// failed or a switch of its routing.
//
// The RCON port is the panel's own: no page gives a server another one. A
// start whose RCON port another server reserves takes a free one itself.

/** Ports something of the host that the panel does not know publishes. */
const published = new Set<number>();
const containers = new Map<string, { running: boolean; labels: Record<string, string> }>();
const mockDeploy = vi.fn();

function notFound(): Error {
  return Object.assign(new Error("no such container"), { statusCode: 404 });
}

vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => ({ deploy: mockDeploy, destroy: vi.fn(async (id: string) => void containers.delete(id)), health: vi.fn(), presets: { register: vi.fn() } })),
  getDockerClient: vi.fn(async () => ({
    getContainer: (id: string) => ({
      inspect: async () => {
        const c = containers.get(id);
        if (!c) throw notFound();
        return {
          State: { Running: c.running, ExitCode: 0, OOMKilled: false, Status: c.running ? "running" : "exited", StartedAt: new Date().toISOString() },
          Image: "sha256:image",
          Config: { Labels: c.labels, Env: [] },
          HostConfig: {},
        };
      },
      stop: async () => {
        const c = containers.get(id);
        if (!c) throw notFound();
        c.running = false;
      },
      // The host's stop sends the container its stop signal: it ends on it.
      kill: async () => {
        const c = containers.get(id);
        if (!c) throw notFound();
        c.running = false;
      },
      remove: async () => {
        if (!containers.delete(id)) throw notFound();
      },
    }),
    getImage: () => ({ inspect: async () => ({ Config: { Env: [] } }) }),
    listContainers: async () => [],
    ping: async () => "OK",
  })),
  CONTAINER_PREFIX_MC: "aethera-mc-",
  CONTAINER_PREFIX_HYT: "aethera-hyt-",
}));
vi.mock("@pruefertit/docker-orchestrator", async (importOriginal) => ({
  // The library's errors are its own.
  ContainerAlreadyStoppedError: (await importOriginal<typeof import("@pruefertit/docker-orchestrator")>()).ContainerAlreadyStoppedError,
  ContainerNotFoundError: (await importOriginal<typeof import("@pruefertit/docker-orchestrator")>()).ContainerNotFoundError,
  startContainer: vi.fn(),
  stopContainer: vi.fn(async (_docker: unknown, id: string) => {
    const c = containers.get(id);
    if (c) c.running = false;
  }),
  listContainers: vi.fn(async () =>
    published.size ? [{ id: "foreign", name: "foreign", ports: [...published].map((publicPort) => ({ publicPort, type: "tcp" })) }] : [],
  ),
  tailLogs: vi.fn().mockResolvedValue([]),
  checkPortAvailable: vi.fn().mockResolvedValue(true),
  pullImage: vi.fn(),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/docker/storage", () => ({
  ensureServerDir: vi.fn().mockResolvedValue(undefined),
  deleteServerDir: vi.fn().mockResolvedValue(undefined),
  getServerDataPath: vi.fn((p: string, i: string) => `/data/run/${p}-${i}`),
  resolveServerDataPath: vi.fn(async (p: string, i: string) => `/data/run/${p}-${i}`),
  getDataDir: vi.fn(() => "/data/run"),
  getBackupDir: vi.fn(() => "/data/backup"),
  getUploadDir: vi.fn(() => "/data/upload"),
}));
vi.mock("@/lib/services/project.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/project.service")>()),
  logAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/server-properties.service", () => ({
  applyPropertiesBeforeStart: vi.fn(async () => {}),
}));

let servers: typeof import("@/lib/services/server.service");
let reservations: typeof import("@/lib/services/port-reservations");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;
const ACTOR = new mongoose.Types.ObjectId().toString();
const PROJECT = "ports-project";
const PORT = 25565;
const KEY = `local:${PORT}/tcp`;
let counter = 0;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  servers = await import("@/lib/services/server.service");
  reservations = await import("@/lib/services/port-reservations");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await (await import("@/lib/db/connection")).connectDB();
  await ServerModel.createIndexes();
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.create({ name: "Ports", key: PROJECT, owner: ACTOR, members: [] });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  containers.clear();
  published.clear();
  let made = 0;
  mockDeploy.mockReset();
  mockDeploy.mockImplementation(async (config: { labels?: Record<string, string> }) => {
    const containerId = `container-${++made}`;
    containers.set(containerId, { running: true, labels: { ...(config.labels ?? {}) } });
    return { containerId, status: "running" };
  });
  return () => vi.restoreAllMocks();
});

/** A server as stored, with no keys unless given: one from before ports were reserved. */
async function stored(fields: Record<string, unknown> = {}): Promise<string> {
  const { insertedId } = await ServerModel.collection.insertOne({
    name: `Secret name ${++counter}`,
    projectKey: PROJECT,
    identifier: `mc-${counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: PORT,
    memory: 1024,
    status: "stopped",
    env: {},
    properties: {},
    access: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...fields,
  });
  return insertedId.toString();
}

/** One that came back from a move without its port, and the server that has it since. */
async function portGivenAway(fields: Record<string, unknown> = {}) {
  const holder = await stored({ portKeys: [KEY] });
  return { holder, id: await stored(fields) };
}

const record = async (id: string) => (await ServerModel.findById(id).lean())!;
const keysOf = async (id: string) => [...((await record(id)).portKeys ?? [])].sort();
/** As the settings page saves: with the port, changed or not. */
const save = (id: string, fields: Record<string, unknown> = {}) =>
  servers.updateServer(id, { port: PORT, ...fields } as never);

const RESERVED = {
  statusCode: 409,
  code: "PORT_RESERVED",
  message: `Port ${PORT} is reserved by another server on this host: give one of the two another port`,
};

describe("a start of a server whose port another server reserves", () => {
  it.each(["startServer", "beginStartServer"] as const)("is refused (%s), naming the port and not the server", async (start) => {
    const { holder, id } = await portGivenAway();
    const refused = await servers[start](id, ACTOR).then(
      () => null,
      (err: Error) => err,
    );
    expect(refused).toMatchObject(RESERVED);
    expect(mockDeploy).not.toHaveBeenCalled();
    expect((await record(id)).status).toBe("stopped");
    expect(await keysOf(id)).toEqual([]);
    expect(await keysOf(holder)).toEqual([KEY]);
    // The one that has the port starts.
    await servers.startServer(holder, ACTOR);
    expect((await record(holder)).status).toBe("running");
  });

  it("is refused at a restart and a rebuild before anything is stopped: it keeps running", async () => {
    const { id } = await portGivenAway({ status: "running", containerId: "old" });
    containers.set("old", { running: true, labels: {} });
    for (const restart of [servers.beginRestartServer, servers.beginRecreateServer, servers.recreateServer]) {
      await expect(restart(id, ACTOR)).rejects.toMatchObject(RESERVED);
      expect((await record(id)).status).toBe("running");
      expect(containers.get("old")?.running).toBe(true);
    }
  });

  it("is refused with the start of the host too", async () => {
    const { id } = await portGivenAway({ startOnBoot: true });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await (await import("@/lib/docker/boot-start")).startServersAfterHostBoot(0);
    expect(warned.mock.calls.flat().join(" ")).toContain(RESERVED.message);
    expect((await record(id)).status).toBe("stopped");
  });

  it("is refused right before the container is made as well: the port went while it was on its way there", async () => {
    const moveId = new mongoose.Types.ObjectId();
    // A move starts its server without the checks a user's start has before it is claimed.
    const { id } = await portGivenAway({ move: { id: moveId, to: "0".repeat(24), since: new Date() } });
    await expect(servers.startForMove(id, String(moveId), ACTOR)).rejects.toMatchObject(RESERVED);
    expect(mockDeploy).not.toHaveBeenCalled();
    expect(await record(id)).toMatchObject({ status: "error", containerStatus: PORT_IN_USE_STATUS });
  });

  it("goes through once it has another port, or the other server has", async () => {
    const { id, holder } = await portGivenAway();
    await servers.updateServer(id, { port: 25566 } as never);
    await servers.startServer(id, ACTOR);
    expect(await keysOf(id)).toEqual(["local:25566/tcp"]);

    const second = await stored();
    await expect(servers.startServer(second, ACTOR)).rejects.toMatchObject(RESERVED);
    await servers.updateServer(holder, { port: 25567 } as never);
    await servers.startServer(second, ACTOR);
    expect(await keysOf(second)).toEqual([KEY]);
  });

  it("does not stand in the way of a save that leaves the port as it is", async () => {
    const { id, holder } = await portGivenAway();
    await save(id, { memory: 2048 });
    expect(await record(id)).toMatchObject({ memory: 2048, port: PORT });
    expect(await keysOf(id)).toEqual([]);
    expect(await keysOf(holder)).toEqual([KEY]);
  });
});

/** A server whose RCON port another server reserves, and that one. */
async function rconGivenAway(fields: Record<string, unknown> = {}) {
  const holder = await stored({ port: 25700, rconPort: 25575, portKeys: ["local:25700/tcp", "local:25575/tcp"] });
  const id = await stored({ port: 25701, rconPort: 25575, portKeys: ["local:25701/tcp"], configRevision: 4, runningRevision: 4, ...fields });
  return { holder, id };
}

/** The ports the last container was made with, and the RCON port its server was told. */
function deployed() {
  const config = mockDeploy.mock.lastCall![0] as { env: Record<string, string>; ports: { host?: number }[] };
  return { rcon: config.env.RCON_PORT, ports: config.ports.map((p) => p.host).sort() };
}

const runs = (id: string) =>
  vi.waitFor(async () => expect((await record(id)).status).toBe("running"), { timeout: 10_000, interval: 20 });

describe("a start of a server whose RCON port another server reserves", () => {
  it.each(["startServer", "beginStartServer"] as const)("takes a free one, reserved, and its container is made with it (%s)", async (start) => {
    const { holder, id } = await rconGivenAway();
    await servers[start](id, ACTOR);
    await runs(id);
    expect(deployed()).toEqual({ rcon: "25576", ports: [25576, 25701] });
    expect(await record(id)).toMatchObject({ port: 25701, rconPort: 25576, configRevision: 5, runningRevision: 5 });
    expect(await keysOf(id)).toEqual(["local:25576/tcp", "local:25701/tcp"]);
    // The other one keeps what it has.
    expect(await record(holder)).toMatchObject({ rconPort: 25575 });
    expect(await keysOf(holder)).toEqual(["local:25575/tcp", "local:25700/tcp"]);
  });

  it("passes over a port that is taken: reserved, in a server's settings, published on the host, the router's, its own game port", async () => {
    const { id } = await rconGivenAway({ port: 25580, portKeys: ["local:25580/tcp"] });
    await stored({ port: 25576, portKeys: ["local:25576/tcp"] });
    await stored({ port: 25900, rconPort: 25577 });
    await stored({ port: 25901, host: "0".repeat(24), move: { id: new mongoose.Types.ObjectId(), to: "local", since: new Date(), port: 25578 } });
    published.add(25579);
    await servers.startServer(id, ACTOR);
    expect((await record(id)).rconPort).toBe(25581);
    const below = await stored({ port: 25702, rconPort: 25564, portKeys: ["local:25702/tcp"] });
    await stored({ port: 25703, rconPort: 25564, portKeys: ["local:25703/tcp", "local:25564/tcp"] });
    await servers.startServer(below, ACTOR);
    expect((await record(below)).rconPort).toBe(25566);
  });

  it("is made anew with it when it has a container from before: one that was stopped and kept", async () => {
    const { id } = await rconGivenAway({ containerId: "old" });
    containers.set("old", { running: false, labels: {} });
    await servers.startServer(id, ACTOR);
    expect(containers.has("old")).toBe(false);
    expect(deployed().rcon).toBe("25576");
    expect((await record(id)).containerId).not.toBe("old");
  });

  it.each(["beginRestartServer", "beginRecreateServer", "recreateServer"] as const)(
    "keeps its port while it runs, and has the new one once its container is made anew (%s)",
    async (restart) => {
      const { id } = await rconGivenAway({ status: "running", containerId: "old" });
      containers.set("old", { running: true, labels: {} });
      await servers.getServerStatus(id);
      // Looking at it changes nothing.
      expect(await record(id)).toMatchObject({ status: "running", rconPort: 25575 });
      await servers[restart](id, ACTOR);
      await vi.waitFor(() => expect(mockDeploy).toHaveBeenCalled(), { timeout: 10_000, interval: 20 });
      await runs(id);
      expect(deployed()).toEqual({ rcon: "25576", ports: [25576, 25701] });
      expect(containers.has("old")).toBe(false);
    },
  );

  it("takes one with the start of the host too", async () => {
    const { id } = await rconGivenAway({ startOnBoot: true });
    await (await import("@/lib/docker/boot-start")).startServersAfterHostBoot(0);
    await runs(id);
    expect((await record(id)).rconPort).toBe(25576);
  });

  it("gives two that start at once two ports", async () => {
    const { id } = await rconGivenAway();
    const other = await stored({ port: 25702, rconPort: 25575, portKeys: ["local:25702/tcp"] });
    await Promise.all([servers.startServer(id, ACTOR), servers.startServer(other, ACTOR)]);
    expect([(await record(id)).rconPort, (await record(other)).rconPort].sort()).toEqual([25576, 25577]);
  });

  it("is refused when no free one is found, in words one can act on, and keeps running where it ran", async () => {
    const { id } = await rconGivenAway({ status: "running", containerId: "old" });
    containers.set("old", { running: true, labels: {} });
    for (let port = 25576; port < 25576 + 500; port++) published.add(port);
    await expect(servers.beginRestartServer(id, ACTOR)).rejects.toMatchObject({
      statusCode: 409,
      code: "RCON_PORT_NONE_FREE",
      message: expect.stringMatching(/25575.*no free port.*(stop|delete)/i),
    });
    expect(await record(id)).toMatchObject({ status: "running", rconPort: 25575 });
    expect(containers.get("old")?.running).toBe(true);
  });

  it("gets none while its game port is another server's: that one is the user's to change first", async () => {
    await stored({ port: 25700, rconPort: 25575, portKeys: [KEY, "local:25575/tcp"] });
    const id = await stored({ rconPort: 25575 });
    await expect(servers.startServer(id, ACTOR)).rejects.toMatchObject(RESERVED);
    expect((await record(id)).rconPort).toBe(25575);
    expect((await servers.getServerStatus(id)).portsTaken).toEqual([PORT]);
  });

  it("is not said on its page: nothing is to be done about it", async () => {
    const { id } = await rconGivenAway();
    expect((await servers.getServerStatus(id)).portsTaken).toBeUndefined();
  });

  it("keeps the port two servers share from before ports were reserved", async () => {
    const id = await stored({ port: 25701, rconPort: 25575 });
    await stored({ port: 25702, rconPort: 25575 });
    await servers.startServer(id, ACTOR);
    expect((await record(id)).rconPort).toBe(25575);
  });
});

describe("the ports of a server that is starting", () => {
  /** A start whose container is being made (its image is pulled) until `go`. */
  function slowDeploy() {
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    mockDeploy.mockImplementationOnce(async () => {
      await held;
      containers.set("slow", { running: true, labels: {} });
      return { containerId: "slow", status: "running" };
    });
    return go;
  }

  it("cannot be changed until its container is made: no other server gets the port it comes up on", async () => {
    const id = await stored({ port: 25800, rconPort: 25801, portKeys: ["local:25800/tcp", "local:25801/tcp"] });
    const go = slowDeploy();
    await servers.beginStartServer(id, ACTOR);
    await vi.waitFor(() => expect(mockDeploy).toHaveBeenCalled(), { timeout: 10_000, interval: 20 });

    for (const ports of [{ port: 25810 }, { rconPort: 25811 }, { rconPort: null }]) {
      await expect(servers.updateServer(id, ports as never), JSON.stringify(ports)).rejects.toMatchObject({
        statusCode: 409,
        code: "SERVER_STARTING",
      });
    }
    // Another server does not get its port meanwhile.
    const another = await stored({ port: 25900, portKeys: ["local:25900/tcp"] });
    await expect(servers.updateServer(another, { port: 25800 } as never)).rejects.toMatchObject({ code: "PORT_IN_USE" });
    // What has nothing to do with its ports is saved, with the port as it is.
    await servers.updateServer(id, { port: 25800, memory: 4096 } as never);

    go();
    await runs(id);
    expect(await record(id)).toMatchObject({ port: 25800, memory: 4096 });
    // Once it runs, it is changed as ever.
    await servers.updateServer(id, { port: 25810 } as never);
    expect(await keysOf(id)).toEqual(["local:25801/tcp", "local:25810/tcp"]);
  });

  it("are the ones its container is made with: a start whose record says others by then makes none", async () => {
    const { applyPropertiesBeforeStart } = await import("@/lib/services/server-properties.service");
    for (const change of [
      { port: 25811, portKeys: ["local:25811/tcp"] },
      { rconPort: 25812, portKeys: ["local:25800/tcp", "local:25812/tcp"] },
      { route: { name: "lobby" } },
      { host: "0123456789abcdef01234567" },
    ]) {
      const id = await stored({ port: 25800, portKeys: ["local:25800/tcp"] });
      // Not by the panel's own ways, which are refused while it starts.
      vi.mocked(applyPropertiesBeforeStart).mockImplementationOnce(async () => {
        await ServerModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: change as never });
      });
      await expect(servers.startServer(id, ACTOR), JSON.stringify(change)).rejects.toMatchObject({ code: "SERVER_CHANGED" });
      expect(mockDeploy).not.toHaveBeenCalled();
      expect((await record(id)).status).toBe("error");
      await ServerModel.deleteMany({});
    }
  });
});

describe("a server from before ports were reserved", () => {
  it("starts, and has its ports reserved from then on when no other server publishes them", async () => {
    const id = await stored({ rconPort: 25575 });
    // The same number on another host, and reached by name, is not this port.
    await stored({ host: "0123456789abcdef01234567" });
    await stored({ route: { name: "lobby" } });
    await servers.startServer(id, ACTOR);
    expect((await record(id)).status).toBe("running");
    expect(await keysOf(id)).toEqual([KEY, "local:25575/tcp"].sort());
  });

  it("starts as ever when it shares its port with another one from then: neither has it reserved", async () => {
    const one = await stored();
    const two = await stored();
    for (const id of [one, two, one]) {
      await servers.startServer(id, ACTOR);
      expect((await record(id)).status).toBe("running");
      // Stopped again: its owner runs one of the two at a time.
      containers.clear();
      await ServerModel.updateOne({ _id: id }, { $set: { status: "stopped" }, $unset: { containerId: 1 } });
      expect(await keysOf(one)).toEqual([]);
      expect(await keysOf(two)).toEqual([]);
      expect((await servers.getServerStatus(id)).portsTaken).toBeUndefined();
    }
    // Once one of them has another port, the other's start reserves it.
    await servers.updateServer(two, { port: 25566 } as never);
    await servers.startServer(one, ACTOR);
    expect(await keysOf(one)).toEqual([KEY]);
  });

  it("gets no port another one shares with it by a save that leaves the port as it is", async () => {
    const one = await stored();
    const two = await stored();
    await save(one, { memory: 2048 });
    await save(two, { memory: 2048 });
    expect(await keysOf(one)).toEqual([]);
    expect(await keysOf(two)).toEqual([]);
    await servers.startServer(two, ACTOR);
    expect((await record(two)).status).toBe("running");
  });

  it("gets none by its other port's change either, only the new one", async () => {
    const one = await stored({ rconPort: 25575 });
    await stored();
    await servers.updateServer(one, { port: PORT, rconPort: 25576 } as never);
    expect(await keysOf(one)).toEqual(["local:25576/tcp"]);
  });

  it("gets none when its keys are worked out again (a move that failed)", async () => {
    const one = await stored();
    const two = await stored();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await reservations.rekeyServer(one);
    expect(await keysOf(one)).toEqual([]);
    expect(warned.mock.calls.flat().join(" ")).toContain(KEY);
    await servers.startServer(two, ACTOR);
    expect((await record(two)).status).toBe("running");
  });

  it("gets none by a move that brings it back, which does not take that for a port given away", async () => {
    const { serverToHost } = await import("@/lib/services/server-move/hosts");
    const one = await stored({ rconPort: 25575, host: "0123456789abcdef01234567" });
    await stored();
    const { identifier } = await record(one);
    const ports = [
      { port: PORT, protocol: "tcp" as const },
      { port: 25575, protocol: "tcp" as const },
    ];
    const went = await serverToHost(
      { _id: (await record(one))._id },
      "local",
      { projectKey: PROJECT, identifier },
      {},
      { list: ports, taken: "without" },
    );
    expect(went).toEqual({ matchedCount: 1, leftOut: [] });
    expect(await keysOf(one)).toEqual(["local:25575/tcp"]);
  });

  it("gets none of its RCON port by a switch of its routing", async () => {
    const routing = await import("@/lib/routing/server-routing.service");
    const one = await stored({ port: PORT, rconPort: 25575, route: { name: "lobby" }, routeKey: "local:lobby" });
    await stored({ port: 25700, rconPort: 25575 });
    await routing.setServerRouting(one, { mode: "port", port: 25800 }, ACTOR);
    expect(await keysOf(one)).toEqual(["local:25800/tcp"]);
  });
});

describe("the server's page", () => {
  it.each([
    ["stopped", {}],
    ["running", { status: "running", containerId: "old" }],
  ])("says of one that is %s which of its ports another server reserves", async (_status, fields) => {
    containers.set("old", { running: true, labels: {} });
    const { id, holder } = await portGivenAway(fields);
    expect((await servers.getServerStatus(id)).portsTaken).toEqual([PORT]);
    expect((await servers.getServerStatus(holder)).portsTaken).toBeUndefined();
  });

  it("says nothing of it while the server moves: the move has its ports in hand", async () => {
    const { id } = await portGivenAway({ move: { id: new mongoose.Types.ObjectId(), to: "0".repeat(24), since: new Date() } });
    expect((await servers.getServerStatus(id)).portsTaken).toBeUndefined();
  });
});
