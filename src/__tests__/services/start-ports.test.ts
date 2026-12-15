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

const containers = new Map<string, { running: boolean; labels: Record<string, string> }>();
const mockDeploy = vi.fn();

function notFound(): Error {
  return Object.assign(new Error("no such container"), { statusCode: 404 });
}

vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => ({ deploy: mockDeploy, destroy: vi.fn(), health: vi.fn(), presets: { register: vi.fn() } })),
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
vi.mock("@pruefertit/docker-orchestrator", () => ({
  startContainer: vi.fn(),
  stopContainer: vi.fn(async (_docker: unknown, id: string) => {
    const c = containers.get(id);
    if (c) c.running = false;
  }),
  listContainers: vi.fn().mockResolvedValue([]),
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

  it("is refused for its RCON port as for its game port", async () => {
    await stored({ port: 25700, rconPort: 25575, portKeys: ["local:25700/tcp", "local:25575/tcp"] });
    const id = await stored({ port: 25701, rconPort: 25575, portKeys: ["local:25701/tcp"] });
    await expect(servers.startServer(id, ACTOR)).rejects.toMatchObject({
      code: "PORT_RESERVED",
      message: expect.stringMatching(/^Port 25575 is reserved/),
    });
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
