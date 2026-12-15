import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";

// A port is reserved, not only checked: each server carries the ports it
// publishes as keys (`<host>:<port>/<protocol>`) under a unique index, written
// in the same write as the port itself. Two creates, a create and a port
// change, or a switch back to a port, that want one port of a host at the
// same moment: one gets it, the other is refused with 409 PORT_IN_USE. That
// holds across panel processes, which share no lock: here the lock of this
// process is off ("two processes"), and the first request waits in its check
// of the host while the second one passes.

/** What the host says about a port that no container publishes; a test can make it wait. */
const host = vi.hoisted(() => ({
  check: async (_port: number): Promise<boolean> => true,
}));
vi.mock("@pruefertit/docker-orchestrator", () => ({
  listContainers: vi.fn(async () => []),
  checkPortAvailable: vi.fn(async (port: number) => host.check(port)),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));
vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => ({ destroy: vi.fn(async () => {}) })),
  // The panel of these tests runs on the host itself: Docker knows no
  // container that it would be.
  getDockerClient: vi.fn(async () => ({
    getContainer: () => ({
      inspect: async () => {
        throw Object.assign(new Error("no such container"), { statusCode: 404 });
      },
      remove: async () => {},
      stop: async () => {},
    }),
  })),
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/services/project.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/project.service")>()),
  logAction: vi.fn(async () => {}),
}));

// Another panel process does not share this process's lock: off when a test says so.
const lock = vi.hoisted(() => ({ off: false }));
vi.mock("@/lib/services/server-folders.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/services/server-folders.service")>();
  return {
    ...real,
    withServerNamesLock: <T,>(where: string | null | undefined, work: () => Promise<T>) =>
      lock.off ? work() : real.withServerNamesLock(where, work),
  };
});

const OWNER = new mongoose.Types.ObjectId().toString();

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let servers: typeof import("@/lib/services/server.service");
let routing: typeof import("@/lib/routing/server-routing.service");
/** Loaded where a test uses it, so the other tests run without it. */
const reservations = () => import("@/lib/services/port-reservations");
let checks: typeof import("@/lib/services/port-check.service");
let mongo: MongoMemoryServer;
let root: string;
let run: string;
let counter = 0;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-port-reservations-"));
  run = path.join(root, "run");
  process.env.AETHERA_DATA_DIR = run;

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  servers = await import("@/lib/services/server.service");
  routing = await import("@/lib/routing/server-routing.service");
  checks = await import("@/lib/services/port-check.service");
  await ServerModel.createIndexes();
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "Acme",
    key: "acme",
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  // A test may have taken the index away.
  await ServerModel.createIndexes();
  await rm(run, { recursive: true, force: true });
  await mkdir(run, { recursive: true });
  lock.off = false;
  host.check = async () => true;
});

afterEach(async () => {
  vi.restoreAllMocks();
  const loaded = await reservations().catch(() => null);
  if (loaded?.portRetry) loaded.portRetry.ms = 30_000;
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * The first check of the host waits until the test lets it go on; every
 * later one answers at once. Resolves once the first one waits.
 */
function holdFirstHostCheck() {
  const held = deferred();
  let calls = 0;
  host.check = async () => {
    if (++calls === 1) await held.promise;
    return true;
  };
  return { waiting: () => until(() => calls >= 1), release: held.resolve };
}

function input(fields: Record<string, unknown> = {}) {
  return {
    name: "Survival",
    identifier: `mc-${++counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 1024,
    ...fields,
  } as never;
}

const create = (fields: Record<string, unknown> = {}) => servers.createServer("acme", input(fields), OWNER);

/** A server stored before reservations: its ports in its settings, no keys. */
async function stored(fields: Record<string, unknown> = {}): Promise<string> {
  const { insertedId } = await ServerModel.collection.insertOne({
    name: "Stored",
    projectKey: "acme",
    identifier: `stored-${++counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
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

const hasPortIndex = async () =>
  (await ServerModel.collection.indexes()).some((index) => index.key.portKeys === 1 && index.unique === true);

const keysOf = async (id: unknown) => [...((await ServerModel.findById(id).lean())?.portKeys ?? [])].sort();
const inUse = { statusCode: 409, code: "PORT_IN_USE" };

describe("the ports a server reserves", () => {
  it("are the ports its container publishes, per host and protocol", async () => {
    expect((await reservations()).portKeysOf({ port: 25565, rconPort: 25575, route: null })).toEqual([
      "local:25565/tcp",
      "local:25575/tcp",
    ]);
    expect((await reservations()).portKeysOf({ port: 25570, host: "node-1", route: null })).toEqual(["node-1:25570/tcp"]);
  });

  it("are over TCP only: the host's check asks only TCP, and a port over UDP needs it asked too", async () => {
    // The host's check (findPortUse) asks a runner about TCP ports alone: the
    // runner's protocol has no field for UDP. Once a server publishes a port
    // over UDP (a query port, an exception), that check must learn UDP
    // first; until then this fails.
    const { publishedPorts } = await import("@/host/rules/ports");
    for (const routed of [false, true]) {
      for (const rconPort of [undefined, null, 25575]) {
        expect(publishedPorts({ port: 25565, rconPort, routed }).every((p) => p.protocol === "tcp")).toBe(true);
      }
    }
  });

  it("are never the router's port for a server reached by name: only its other ports", async () => {
    expect((await reservations()).portKeysOf({ port: 25565, route: { name: "lobby" } })).toEqual([]);
    expect((await reservations()).portKeysOf({ port: 25565, rconPort: 25575, route: { name: "lobby" } })).toEqual([
      "local:25575/tcp",
    ]);
  });

  it("are, while it moves, also those it gets on the target", async () => {
    expect(
      (await reservations()).portKeysOf({ port: 25565, host: "node-1", route: null, move: { to: "node-2" } }),
    ).toEqual(["node-1:25565/tcp", "node-2:25565/tcp"]);
    // A port picked for the target.
    expect(
      (await reservations()).portKeysOf({ port: 25565, host: "node-1", route: null, move: { to: "node-2", port: 25570 } }),
    ).toEqual(["node-1:25565/tcp", "node-2:25570/tcp"]);
    // Reached by name there: no game port there.
    expect(
      (await reservations()).portKeysOf({
        port: 25565,
        rconPort: 25575,
        host: "node-1",
        route: null,
        move: { to: "node-2", routeName: "lobby" },
      }),
    ).toEqual(["node-1:25565/tcp", "node-1:25575/tcp", "node-2:25575/tcp"]);
  });

  it("are exactly the ports its container is deployed with", async () => {
    const { deployConfigFromDoc } = await import("@/lib/docker/helpers");
    const kinds = [
      { port: 25565, rconPort: 25575 },
      { port: 25566 },
      { port: 25565, route: { name: "lobby" } },
      { port: 25565, rconPort: 25575, route: { name: "lobby", proxy: "paper" } },
      { port: 25567, host: "node-1" },
    ];
    for (const fields of kinds) {
      const server = { name: "s", projectKey: "acme", identifier: "s", runtime: "minecraft", image: "itzg/minecraft-server",
        tag: "stable", memory: 1024, env: {}, properties: {}, ...fields } as never;
      const deployed = (deployConfigFromDoc(server, "/data").ports ?? [])
        .map((p) => `${(fields as { host?: string }).host ?? "local"}:${p.host}/${p.protocol}`)
        .sort();
      expect(deployed).toEqual((await reservations()).portKeysOf(server).sort());
    }
  });

  it("are written with the server it creates", async () => {
    const server = await create({ port: 25600, rconPort: 25610 });
    expect(await keysOf(server._id)).toEqual(["local:25600/tcp", "local:25610/tcp"]);
    const onNode = await stored({ host: "node-1", port: 25600 });
    expect(await keysOf(onNode)).toEqual([]);
  });

  it("go with a port that changes, and the old one is free for another server", async () => {
    const server = await create({ port: 25600, rconPort: 25610 });

    await servers.updateServer(String(server._id), { port: 25601 });

    expect(await keysOf(server._id)).toEqual(["local:25601/tcp", "local:25610/tcp"]);
    expect(await checks.findPortUse({ ports: [25600] })).toBeNull();
    await expect(create({ port: 25600 })).resolves.toBeTruthy();
    // Its RCON port taken away is free again too.
    await servers.updateServer(String(server._id), { rconPort: null } as never);
    expect(await keysOf(server._id)).toEqual(["local:25601/tcp"]);
  });

  it("go with the server", async () => {
    const server = await create({ port: 25600 });
    await servers.deleteServer(String(server._id), OWNER);
    await expect(create({ port: 25600 })).resolves.toBeTruthy();
  });

  it("are refused by the database when another server has one, per host and protocol", async () => {
    await stored({ portKeys: ["local:19132/udp", "local:25600/tcp"] });

    await expect(stored({ portKeys: ["local:25600/tcp"] })).rejects.toMatchObject({ code: 11000 });
    // The same number over another protocol, or on another host, is another port.
    await expect(stored({ portKeys: ["local:19132/tcp"] })).resolves.toBeTruthy();
    await expect(stored({ portKeys: ["node-1:25600/tcp"] })).resolves.toBeTruthy();
    // Servers that reserve nothing never meet.
    await expect(stored({ portKeys: [] })).resolves.toBeTruthy();
    await expect(stored({ portKeys: [] })).resolves.toBeTruthy();
    await expect(stored()).resolves.toBeTruthy();
    await expect(stored()).resolves.toBeTruthy();
  });

  it("count for the check: a port another server reserves is its, whatever its settings say", async () => {
    await stored({ port: 25700, portKeys: ["local:25600/tcp", "local:19132/udp"] });

    expect(await checks.findPortUse({ ports: [25600] })).toEqual({ port: 25600, protocol: "tcp", by: "server" });
    expect(await checks.findPortUse({ ports: [{ port: 19132, protocol: "udp" }] })).toEqual({
      port: 19132,
      protocol: "udp",
      by: "server",
    });
    // Over TCP, 19132 is another port.
    expect(await checks.findPortUse({ ports: [19132] })).toBeNull();
  });
});

describe("two requests for one port of a host at the same moment, in two panel processes", () => {
  it("two creates: one gets the port, the other is refused and leaves nothing", async () => {
    lock.off = true;
    const first = holdFirstHostCheck();
    const a = create({ identifier: "first", port: 25600 });
    await first.waiting();

    // Checked and created while the first waits in its check of the host.
    await create({ identifier: "second", port: 25600 });
    first.release();

    await expect(a).rejects.toMatchObject({ ...inUse, message: "Port 25600 is already used by another server" });
    expect(await ServerModel.countDocuments({ port: 25600 })).toBe(1);
    expect((await ServerModel.findOne({ port: 25600 }).lean())?.identifier).toBe("second");
    // The refused one made no folder.
    expect(await readdir(run)).toEqual(["acme-second"]);
  });

  it("two creates whose RCON and game ports meet", async () => {
    lock.off = true;
    const first = holdFirstHostCheck();
    const a = create({ identifier: "first", port: 25600, rconPort: 25610 });
    await first.waiting();

    await create({ identifier: "second", port: 25610 });
    first.release();

    await expect(a).rejects.toMatchObject({ ...inUse, message: "Port 25610 is already used by another server" });
    expect(await ServerModel.countDocuments()).toBe(1);
  });

  it("a create and a port change, the create first: the change is refused and changes nothing", async () => {
    const other = await create({ port: 25500 });
    lock.off = true;
    const first = holdFirstHostCheck();
    const changing = servers.updateServer(String(other._id), { port: 25600, memory: 2048 });
    await first.waiting();

    const made = await create({ port: 25600 });
    first.release();

    await expect(changing).rejects.toMatchObject(inUse);
    const after = (await ServerModel.findById(other._id).lean())!;
    expect(after).toMatchObject({ port: 25500, memory: 1024 });
    expect(await keysOf(other._id)).toEqual(["local:25500/tcp"]);
    expect(await keysOf(made._id)).toEqual(["local:25600/tcp"]);
  });

  it("a create and a port change, the change first: the create is refused", async () => {
    const other = await create({ port: 25500 });
    lock.off = true;
    const first = holdFirstHostCheck();
    const creating = create({ port: 25600 });
    await first.waiting();

    await servers.updateServer(String(other._id), { port: 25600 });
    first.release();

    await expect(creating).rejects.toMatchObject(inUse);
    expect(await ServerModel.countDocuments()).toBe(1);
    expect(await keysOf(other._id)).toEqual(["local:25600/tcp"]);
  });

  it("a create and a switch back to a port of its own: the second to write is refused", async () => {
    const routed = await stored({ route: { name: "lobby" }, routeKey: "local:lobby" });
    lock.off = true;
    const first = holdFirstHostCheck();
    const switching = routing.setServerRouting(routed, { mode: "port", port: 25600 }, OWNER);
    await first.waiting();

    await create({ port: 25600 });
    first.release();

    await expect(switching).rejects.toMatchObject(inUse);
    const after = (await ServerModel.findById(routed).lean())!;
    expect(after.route?.name).toBe("lobby");
    expect(await keysOf(routed)).toEqual([]);
  });
});

describe("a write that works its keys out from what it read", () => {
  it("is refused, and writes nothing, when another process changed the server's ports meanwhile", async () => {
    const server = await create({ port: 25500, rconPort: 25510 });
    lock.off = true;
    const first = holdFirstHostCheck();
    const changing = servers.updateServer(String(server._id), { port: 25600 });
    await first.waiting();

    // Another process gives it another RCON port meanwhile.
    await servers.updateServer(String(server._id), { rconPort: 25520 });
    first.release();

    await expect(changing).rejects.toMatchObject({ statusCode: 409, code: "SERVER_CHANGED" });
    expect(await ServerModel.findById(server._id).lean()).toMatchObject({ port: 25500, rconPort: 25520 });
    expect(await keysOf(server._id)).toEqual(["local:25500/tcp", "local:25520/tcp"]);
  });
});

describe("when the panel starts", () => {
  it("gives each server the keys of the ports it publishes", async () => {
    const plain = await stored({ port: 25600, rconPort: 25610 });
    const routed = await stored({ port: 25565, rconPort: 25620, route: { name: "lobby" }, routeKey: "local:lobby" });
    const onNode = await stored({ port: 25600, host: "node-1" });

    await (await reservations()).assignPortKeys();

    expect(await keysOf(plain)).toEqual(["local:25600/tcp", "local:25610/tcp"]);
    expect(await keysOf(routed)).toEqual(["local:25620/tcp"]);
    expect(await keysOf(onNode)).toEqual(["node-1:25600/tcp"]);
  });

  it("reserves a port two servers share from before for neither, says so, and changes nothing else", async () => {
    const first = await stored({ port: 25600, rconPort: 25610 });
    const second = await stored({ port: 25600 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await (await reservations()).assignPortKeys();

    expect(await keysOf(first)).toEqual(["local:25610/tcp"]);
    expect(await keysOf(second)).toEqual([]);
    expect(result.shared).toEqual(["local:25600/tcp"]);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/local:25600\/tcp/);
    expect((await ServerModel.findById(second).lean())?.port).toBe(25600);
    // The check still sees both.
    expect(await checks.findPortUse({ ports: [25600] })).toMatchObject({ by: "server" });

    // Once one of them is gone, the other gets it at the next start.
    await ServerModel.deleteOne({ _id: first });
    await (await reservations()).assignPortKeys();
    expect(await keysOf(second)).toEqual(["local:25600/tcp"]);
  });

  it("never takes a key from the server that holds it", async () => {
    const holder = await stored({ port: 25600, portKeys: ["local:25600/tcp"] });
    const older = await stored({ port: 25600 });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await (await reservations()).assignPortKeys();

    expect(await keysOf(holder)).toEqual(["local:25600/tcp"]);
    expect(await keysOf(older)).toEqual([]);
  });

  it("puts right the keys a process left that stopped between two writes", async () => {
    // Its mark went, and the panel stopped before its keys were worked out anew.
    const id = await stored({ port: 25600, host: "node-1", portKeys: ["node-0:25600/tcp", "node-1:25600/tcp"] });
    // One that moves keeps what it has, and gets what it lacks.
    const moving = await stored({
      port: 25610,
      host: "node-1",
      portKeys: ["node-0:25610/tcp"],
      move: { id: new mongoose.Types.ObjectId(), to: "node-2", since: new Date() },
    });

    await (await reservations()).assignPortKeys();

    expect(await keysOf(id)).toEqual(["node-1:25600/tcp"]);
    expect(await keysOf(moving)).toEqual(["node-0:25610/tcp", "node-1:25610/tcp", "node-2:25610/tcp"]);
  });

  it("builds the unique index", async () => {
    await (await reservations()).assignPortKeys();
    const indexes = await ServerModel.collection.indexes();
    expect(indexes.find((index) => index.key.portKeys === 1)).toMatchObject({
      unique: true,
      partialFilterExpression: { portKeys: { $type: "string" } },
    });
  });
});

describe("the keys of a server whose move is over", () => {
  it("are those of where it is now, once the mark has gone", async () => {
    const id = await stored({ port: 25600, host: "node-1", portKeys: ["node-0:25600/tcp", "node-1:25600/tcp"] });

    await (await reservations()).rekeyServer(id);

    expect(await keysOf(id)).toEqual(["node-1:25600/tcp"]);
  });

  it("stay as they are while the mark is on", async () => {
    const id = await stored({
      port: 25600,
      host: "node-1",
      portKeys: ["node-0:25600/tcp", "node-1:25600/tcp", "node-2:25600/tcp"],
      move: { id: new mongoose.Types.ObjectId(), to: "node-2", since: new Date() },
    });

    await (await reservations()).rekeyServer(id);

    expect(await keysOf(id)).toEqual(["node-0:25600/tcp", "node-1:25600/tcp", "node-2:25600/tcp"]);
  });
});

describe("the unique index of the keys", () => {
  it("is built at the start once the keys two servers hold are taken off one, and refuses then what two processes ask at once", async () => {
    // Written while the index was missing (a build that failed, a dump restored without it).
    await ServerModel.collection.dropIndex("portKeys_1");
    const first = await stored({ port: 25600, portKeys: ["local:25600/tcp"] });
    const second = await stored({ port: 25600, portKeys: ["local:25600/tcp"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await (await reservations()).assignPortKeys();

    expect(result.indexed).toBe(true);
    expect(await hasPortIndex()).toBe(true);
    expect(error).not.toHaveBeenCalled();
    // One of the two keeps the key.
    expect([...(await keysOf(first)), ...(await keysOf(second))]).toEqual(["local:25600/tcp"]);

    // Two panel processes that want one port at once: the database refuses one.
    lock.off = true;
    const held = holdFirstHostCheck();
    const a = create({ identifier: "first", port: 25700 });
    await held.waiting();
    await create({ identifier: "second", port: 25700 });
    held.release();
    await expect(a).rejects.toMatchObject(inUse);
    expect(await ServerModel.countDocuments({ port: 25700 })).toBe(1);
  });

  it("is missing, and this process's lock still keeps two creates of one port apart: the second is refused", async () => {
    // Written while the index was missing (a build that failed): nothing in
    // the database refuses a key held twice now.
    await ServerModel.collection.dropIndex("portKeys_1");
    expect(await hasPortIndex()).toBe(false);
    const first = holdFirstHostCheck();
    const a = create({ identifier: "first", port: 25700 });
    await first.waiting();

    // The second waits for the lock of the host, and checks once the first has written.
    const b = create({ identifier: "second", port: 25700 });
    first.release();

    const [made, refused] = await Promise.allSettled([a, b]);
    expect(made.status).toBe("fulfilled");
    expect(refused).toMatchObject({
      status: "rejected",
      reason: { ...inUse, message: "Port 25700 is already used by another server" },
    });
    expect(await ServerModel.countDocuments({ port: 25700 })).toBe(1);
    expect(await hasPortIndex()).toBe(false);
  });

  it("is built while two servers that both move hold one key: the one that does not keep it gives it up", async () => {
    // Two marks at once, written while the index was missing: both hold node-2:25600.
    await ServerModel.collection.dropIndex("portKeys_1");
    const moveOne = new mongoose.Types.ObjectId();
    const moveTwo = new mongoose.Types.ObjectId();
    const one = await stored({
      port: 25600,
      host: "node-1",
      portKeys: ["node-1:25600/tcp", "node-2:25600/tcp"],
      move: { id: moveOne, to: "node-2", since: new Date() },
    });
    const two = await stored({
      port: 25600,
      host: "node-3",
      portKeys: ["node-3:25600/tcp", "node-2:25600/tcp"],
      move: { id: moveTwo, to: "node-2", since: new Date() },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await (await reservations()).assignPortKeys();

    expect(result.indexed).toBe(true);
    expect(await hasPortIndex()).toBe(true);
    // One of them keeps it; each keeps the port of the host it is on, and its mark.
    const kept = [...(await keysOf(one)), ...(await keysOf(two))].filter((key) => key === "node-2:25600/tcp");
    expect(kept).toEqual(["node-2:25600/tcp"]);
    expect(await keysOf(one)).toContain("node-1:25600/tcp");
    expect(await keysOf(two)).toContain("node-3:25600/tcp");
    expect((await ServerModel.findById(one).lean())?.move?.id.toString()).toBe(moveOne.toString());
    expect((await ServerModel.findById(two).lean())?.move?.id.toString()).toBe(moveTwo.toString());
  });

  it("leaves a key two moving servers hold with the one on that host now, read first or not", async () => {
    // `one` was switched to node-2 (its container may run there); `two` only marked it, and is read last.
    await ServerModel.collection.dropIndex("portKeys_1");
    const moveOne = new mongoose.Types.ObjectId();
    const moveTwo = new mongoose.Types.ObjectId();
    const one = await stored({
      port: 25600,
      host: "node-2",
      portKeys: ["node-1:25600/tcp", "node-2:25600/tcp"],
      move: { id: moveOne, to: "node-2", since: new Date() },
    });
    const two = await stored({
      port: 25600,
      host: "node-3",
      portKeys: ["node-3:25600/tcp", "node-2:25600/tcp"],
      move: { id: moveTwo, to: "node-2", since: new Date() },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await (await reservations()).assignPortKeys()).indexed).toBe(true);

    expect(await keysOf(one)).toContain("node-2:25600/tcp");
    expect(await keysOf(two)).not.toContain("node-2:25600/tcp");
    expect(await keysOf(two)).toContain("node-3:25600/tcp");
  });

  it("says once per process which ports two servers share, however often it is tried again", async () => {
    await ServerModel.collection.dropIndex("portKeys_1");
    // Two servers that share a port from before keys, and one that does not reserve another's.
    await stored({ port: 25600 });
    await stored({ port: 25600 });
    await stored({ port: 25610, portKeys: ["local:25610/tcp"] });
    await stored({ port: 25610 });
    const loaded = await reservations();
    loaded.portRetry.ms = 20;
    // The index cannot be built for a while: each try runs the whole assignment again.
    let builds = 0;
    const real = ServerModel.collection.createIndex.bind(ServerModel.collection);
    vi.spyOn(ServerModel.collection, "createIndex").mockImplementation(((...args: Parameters<typeof real>) =>
      ++builds <= 3 ? Promise.reject(new Error("not now")) : real(...args)) as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    await loaded.assignPortKeys();
    await until(hasPortIndex);

    expect(builds).toBe(4);
    const said = warn.mock.calls.map((call) => String(call[0]));
    expect(said.filter((line) => /local:25600\/tcp is published by more than one server/.test(line))).toHaveLength(1);
    expect(said.filter((line) => /does not reserve local:25610\/tcp/.test(line))).toHaveLength(1);
  });

  it("is tried again until it holds when it cannot be built, said as an error each time", async () => {
    await ServerModel.collection.dropIndex("portKeys_1");
    const loaded = await reservations();
    loaded.portRetry.ms = 20;
    const build = vi
      .spyOn(ServerModel.collection, "createIndex")
      .mockRejectedValueOnce(new Error("not now"))
      .mockRejectedValueOnce(new Error("not now"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await loaded.assignPortKeys();

    expect(result.indexed).toBe(false);
    await until(hasPortIndex);
    const said = error.mock.calls.filter((call) => /unique index of port keys could not be built/.test(String(call[0])));
    expect(said).toHaveLength(2);
    expect(build).toHaveBeenCalledTimes(3);
  });
});

describe("a server whose move's mark goes", () => {
  /** The rekey after the mark waits for as long as the test runs: only the mark's own write is seen. */
  function rekeyNeverReads() {
    const real = ServerModel.findById.bind(ServerModel);
    vi.spyOn(ServerModel, "findById").mockImplementation(((id: string) => {
      const query = real(id);
      return {
        lean: () => query.lean(),
        // The rekey's read: the fields its keys come from.
        select: (fields: string) => (/portKeys/.test(fields) ? { lean: () => new Promise(() => {}) } : query.select(fields)),
      };
    }) as never);
  }

  it("loses the keys of the host it left in the same write as the mark: never unmarked with them", async () => {
    const moveId = new mongoose.Types.ObjectId();
    const id = await stored({
      port: 25600,
      rconPort: 25610,
      host: "node-1",
      portKeys: ["node-0:25600/tcp", "node-0:25610/tcp", "node-1:25600/tcp", "node-1:25610/tcp"],
      move: { id: moveId, to: "node-1", since: new Date() },
    });
    rekeyNeverReads();

    void (await reservations()).unmark(id, moveId);

    await until(async () => !(await ServerModel.findById(id).lean())?.move);
    expect(await keysOf(id)).toEqual(["node-1:25600/tcp", "node-1:25610/tcp"]);
  });

  it("gives the keys of the host it left free once where it stays is decided, and keeps the mark", async () => {
    const moveId = new mongoose.Types.ObjectId();
    const id = await stored({
      port: 25600,
      host: "node-0",
      portKeys: ["node-0:25600/tcp", "node-1:25600/tcp"],
      move: { id: moveId, to: "node-1", since: new Date() },
    });

    // Another move's settling changes nothing.
    await (await reservations()).settleKeys(id, new mongoose.Types.ObjectId());
    expect(await keysOf(id)).toEqual(["node-0:25600/tcp", "node-1:25600/tcp"]);

    await (await reservations()).settleKeys(id, moveId);
    expect(await keysOf(id)).toEqual(["node-0:25600/tcp"]);
    expect((await ServerModel.findById(id).lean())?.move).toBeTruthy();
    // The port it left is another server's to have.
    await expect(stored({ host: "node-1", port: 25600, portKeys: ["node-1:25600/tcp"] })).resolves.toBeTruthy();
  });

  it("on the panel's own machine keeps the keys there", async () => {
    const moveId = new mongoose.Types.ObjectId();
    const id = await stored({
      port: 25600,
      portKeys: ["local:25600/tcp", "node-1:25600/tcp"],
      move: { id: moveId, to: "local", since: new Date() },
    });

    await (await reservations()).unmark(id, moveId);

    expect(await ServerModel.findById(id).lean()).not.toHaveProperty("move");
    expect(await keysOf(id)).toEqual(["local:25600/tcp"]);
  });

  it("keeps its mark when the mark is another move's, and gets the keys it lacks once it is gone", async () => {
    const moveId = new mongoose.Types.ObjectId();
    const id = await stored({
      port: 25600,
      host: "node-1",
      move: { id: moveId, to: "node-1", since: new Date() },
    });

    await (await reservations()).unmark(id, new mongoose.Types.ObjectId());
    expect((await ServerModel.findById(id).lean())?.move).toBeTruthy();

    // A record from before keys: it had none, and has its own after.
    await (await reservations()).unmark(id, moveId);
    expect(await keysOf(id)).toEqual(["node-1:25600/tcp"]);
  });
});

describe("the keys of a server whose move is over, when they cannot be set at once", () => {
  it("are set again a while later: until then the server holds a port it left, never lacks one", async () => {
    const id = await stored({ port: 25600, host: "node-1", portKeys: ["node-0:25600/tcp", "node-1:25600/tcp"] });
    const loaded = await reservations();
    loaded.portRetry.ms = 20;
    vi.spyOn(ServerModel, "findById").mockImplementationOnce(() => {
      throw new Error("the database is away for a moment");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await loaded.rekeyServer(id);

    expect(error).toHaveBeenCalled();
    expect(await keysOf(id)).toEqual(["node-0:25600/tcp", "node-1:25600/tcp"]);
    // Tried again without a restart: the port it left on node-0 is free again.
    await until(async () => (await keysOf(id)).join() === "node-1:25600/tcp");
    await expect(stored({ host: "node-0", port: 25600, portKeys: ["node-0:25600/tcp"] })).resolves.toBeTruthy();
  });
});
