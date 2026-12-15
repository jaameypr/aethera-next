import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import type { PortCheck } from "@/host/types";

// Is a port free for a server? Two things are asked: does another server of
// the same host have the port in its settings, and does the host say that a
// container publishes it or something listens on it.

/** What the host answers, and what it was asked (the protocol only when it is not TCP). */
let hostAnswer: (port: number, protocol: string) => PortCheck;
const asked: { host: string | null | undefined; port: number; ignoreContainerId?: string; protocol?: string }[] = [];

vi.mock("@/lib/hosts", () => ({
  LOCAL_HOST_ID: "local",
  hostFor: (record: { host?: string | null } | null | undefined) => ({
    ports: {
      check: async (port: number, options?: { ignoreContainerId?: string; protocol?: string }) => {
        const protocol = options?.protocol ?? "tcp";
        asked.push({
          host: record?.host,
          port,
          ignoreContainerId: options?.ignoreContainerId,
          ...(protocol !== "tcp" ? { protocol } : {}),
        });
        return hostAnswer(port, protocol);
      },
    },
  }),
}));

/** The players' domain of each host that has one. */
const domains: Record<string, string> = {};
vi.mock("@/lib/routing/routes-sync", () => ({
  playersDomainOf: async (host: string) => domains[host] ?? null,
}));

let svc: typeof import("@/lib/services/port-check.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let InstalledModuleModel: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
let HttpError: typeof import("@/lib/api/errors").HttpError;

let mongo: MongoMemoryServer;
let counter = 0;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  svc = await import("@/lib/services/port-check.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  InstalledModuleModel = (await import("@/lib/db/models/installed-module")).InstalledModuleModel;
  HttpError = (await import("@/lib/api/errors")).HttpError;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await InstalledModuleModel.deleteMany({});
  asked.length = 0;
  for (const key of Object.keys(domains)) delete domains[key];
  hostAnswer = () => ({ status: "free" });
});

async function seedServer(overrides: Record<string, unknown> = {}) {
  const n = ++counter;
  return ServerModel.create({
    name: `Secret name ${n}`,
    projectKey: "other-project",
    identifier: `mc-${n}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status: "stopped",
    ...overrides,
  });
}

describe("a port that is free", () => {
  it("is one no other server has and the host has nothing on", async () => {
    await seedServer({ port: 25565, rconPort: 25575 });

    expect(await svc.findPortUse({ ports: [25566, 25576] })).toBeNull();
    expect(asked.map((question) => question.port)).toEqual([25566, 25576]);
    await expect(svc.assertPortsFree({ ports: [25566, 25576] })).resolves.toBeUndefined();
  });

  it("is still free when the host could not be asked: a start will tell", async () => {
    hostAnswer = () => ({ status: "unknown", reason: "connect ENOENT /var/run/docker.sock" });

    expect(await svc.findPortUse({ ports: [25565] })).toBeNull();
  });
});

describe("a port an installed module has", () => {
  const NODE = "0123456789abcdef01234567";
  beforeEach(async () => {
    // Stopped: nothing on the host shows its port.
    await InstalledModuleModel.collection.insertOne({ moduleId: "stats", status: "stopped", assignedPort: 4000 });
    await InstalledModuleModel.collection.insertOne({ moduleId: "discord", status: "running" });
  });

  it("is in use on the panel's machine, also while the module is stopped, and says so", async () => {
    for (const host of [undefined, null, "local"]) {
      expect(await svc.findPortUse({ ports: [3999, 4000], host })).toEqual({ port: 4000, protocol: "tcp", by: "module" });
    }
    expect(await svc.findPortUse({ ports: [4000], quick: true })).toMatchObject({ by: "module" });
    await expect(svc.assertPortsFree({ ports: [4000] })).rejects.toMatchObject({
      statusCode: 409,
      code: "PORT_IN_USE",
      message: "Port 4000 is already used by a module of the panel",
    });
  });

  it("is free on a node, over UDP, and for the module itself", async () => {
    expect(await svc.findPortUse({ ports: [4000], host: NODE })).toBeNull();
    expect(await svc.findPortUse({ ports: [{ port: 4000, protocol: "udp" }] })).toBeNull();
    expect(await svc.findPortUse({ ports: [4000], exceptModuleId: "stats" })).toBeNull();
    expect(await svc.findPortUse({ ports: [4000], exceptModuleId: "discord" })).toMatchObject({ by: "module" });
  });
});

describe("a port another server has", () => {
  it.each([
    ["as its game port", { port: 25565 }, 25565],
    ["as its RCON port", { port: 25000, rconPort: 25575 }, 25575],
  ])("is in use, %s, whether that server runs or not", async (_how, settings, port) => {
    await seedServer({ ...settings, status: "stopped" });

    expect(await svc.findPortUse({ ports: [port] })).toEqual({ port, protocol: "tcp", by: "server" });
    expect(await svc.findPortUse({ ports: [24000, port] })).toEqual({ port, protocol: "tcp", by: "server" });
    // The database answered: the host is not asked.
    expect(asked).toEqual([]);
  });

  it("is in use on the local host whether that server names it or names no host", async () => {
    await seedServer({ port: 25565 });
    await seedServer({ port: 25566, host: "local" });

    for (const host of [undefined, null, "local"]) {
      expect(await svc.findPortUse({ ports: [25565], host })).toEqual({ port: 25565, protocol: "tcp", by: "server" });
      expect(await svc.findPortUse({ ports: [25566], host })).toEqual({ port: 25566, protocol: "tcp", by: "server" });
    }
  });

  it("is free on another host: a port is taken per host", async () => {
    await seedServer({ port: 25565, host: "node-7" });
    await seedServer({ port: 25566 });

    expect(await svc.findPortUse({ ports: [25565] })).toBeNull();
    expect(await svc.findPortUse({ ports: [25566], host: "node-7" })).toBeNull();
    expect(await svc.findPortUse({ ports: [25565], host: "node-7" })).toEqual({
      port: 25565,
      protocol: "tcp",
      by: "server",
    });
  });

  it("is not in use by the server that asks for itself", async () => {
    const mine = await seedServer({ port: 25565, rconPort: 25575 });

    expect(
      await svc.findPortUse({ ports: [25565, 25575], exceptServerId: String(mine._id) }),
    ).toBeNull();
  });
});

describe("a port the host has something on", () => {
  it("is in use when a container publishes it", async () => {
    hostAnswer = (port) =>
      port === 25570 ? { status: "taken", by: "container", container: "someone-elses" } : { status: "free" };

    expect(await svc.findPortUse({ ports: [25565, 25570] })).toEqual({ port: 25570, protocol: "tcp", by: "container" });
  });

  it("is in use when something listens on it", async () => {
    hostAnswer = () => ({ status: "taken", by: "listener" });

    expect(await svc.findPortUse({ ports: [25565] })).toEqual({ port: 25565, protocol: "tcp", by: "listener" });
  });

  it("is asked of the server's host, leaving out the server's own container", async () => {
    await svc.findPortUse({ ports: [25565], host: "node-7", ignoreContainerId: "container-1" });

    expect(asked).toEqual([{ host: "node-7", port: 25565, ignoreContainerId: "container-1" }]);
  });
});

describe("a port over UDP", () => {
  it("is asked of the host over UDP, and is another port than the one of its number over TCP", async () => {
    hostAnswer = (port, protocol) =>
      port === 24454 && protocol === "udp" ? { status: "taken", by: "listener" } : { status: "free" };

    expect(await svc.findPortUse({ ports: [24454] })).toBeNull();
    expect(await svc.findPortUse({ ports: [24454, { port: 24454, protocol: "udp" }], host: "node-7" })).toEqual({
      port: 24454,
      protocol: "udp",
      by: "listener",
    });
    expect(asked.slice(1)).toEqual([
      { host: "node-7", port: 24454 },
      { host: "node-7", port: 24454, protocol: "udp" },
    ]);
    await expect(svc.assertPortsFree({ ports: [{ port: 24454, protocol: "udp" }] })).rejects.toMatchObject({
      statusCode: 409,
      code: "PORT_IN_USE",
      message: "Port 24454 (UDP) is already in use on the host",
    });
  });

  it("is not in the way of a server when its host cannot say (a runner that asks over TCP only)", async () => {
    hostAnswer = (_port, protocol) =>
      protocol === "udp" ? { status: "unknown", reason: "asks over TCP only" } : { status: "free" };
    expect(await svc.findPortUse({ ports: [{ port: 24454, protocol: "udp" }], host: "node-7" })).toBeNull();
  });
});

describe("asking for a port that is in use", () => {
  it("is refused with 409 and a code, without naming whose it is", async () => {
    await seedServer({ port: 25565 });

    const refusal = await svc.assertPortsFree({ ports: [25565] }).catch((err) => err);

    expect(refusal).toBeInstanceOf(HttpError);
    expect(refusal).toMatchObject({
      statusCode: 409,
      code: "PORT_IN_USE",
      message: "Port 25565 is already used by another server",
    });
    expect(refusal.message).not.toContain("Secret name");
  });

  it("says so when it is the host that has the port", async () => {
    hostAnswer = () => ({ status: "taken", by: "container", container: "someone-elses" });

    const refusal = await svc.assertPortsFree({ ports: [25565] }).catch((err) => err);

    expect(refusal).toMatchObject({
      statusCode: 409,
      code: "PORT_IN_USE",
      message: "Port 25565 is already in use on the host",
    });
    expect(refusal.message).not.toContain("someone-elses");
  });
});

describe("what is not a port", () => {
  it.each([[0], [-1], [65536], [25565.5], [Number.NaN], ["25565"], [null], [{}]])(
    "is refused as a bad request: %j",
    async (port) => {
      const refusal = await svc.assertPortsFree({ ports: [port as number] }).catch((err) => err);

      expect(refusal).toMatchObject({
        statusCode: 400,
        message: "A port must be a whole number between 1 and 65535",
      });
      expect(asked).toEqual([]);
    },
  );
});

describe("a server reached by name", () => {
  it("does not hold its game port, but holds its RCON port", async () => {
    await seedServer({ port: 25565, rconPort: 25575, route: { name: "alpha" }, routeKey: "local:alpha" });

    expect(await svc.findPortUse({ ports: [25565] })).toBeNull();
    expect(await svc.findPortUse({ ports: [25575] })).toEqual({ port: 25575, protocol: "tcp", by: "server" });
    expect(await svc.findPortUse({ ports: [25565, 25575] })).toEqual({ port: 25575, protocol: "tcp", by: "server" });
  });

  it("does not hold the game port it gets on a move to the host", async () => {
    await seedServer({
      port: 25565,
      route: { name: "alpha" },
      routeKey: "local:alpha",
      host: "node-1",
      move: { id: new mongoose.Types.ObjectId(), to: "node-2", since: new Date(), port: 25570, routeName: "alpha" },
    });
    await seedServer({ port: 25580, move: { id: new mongoose.Types.ObjectId(), to: "node-2", since: new Date(), port: 25581 } });

    expect(await svc.findPortUse({ ports: [25570], host: "node-2" })).toBeNull();
    expect(await svc.findPortUse({ ports: [25565], host: "node-2" })).toBeNull();
    expect(await svc.findPortUse({ ports: [25581], host: "node-2" })).toEqual({ port: 25581, protocol: "tcp", by: "server" });
  });
});

describe("port 25565 on a host that routes by name", () => {
  it("belongs to the router, and says so", async () => {
    domains.local = "mc.example.com";

    expect(await svc.findPortUse({ ports: [25565] })).toEqual({ port: 25565, protocol: "tcp", by: "router" });
    expect(await svc.findPortUse({ ports: [25570, 25565] })).toEqual({ port: 25565, protocol: "tcp", by: "router" });
    expect(await svc.findPortUse({ ports: [25570] })).toBeNull();
    const refusal = await svc.assertPortsFree({ ports: [25565] }).catch((e) => e);
    expect(refusal).toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
    // Another host, without a domain: as before.
    expect(await svc.findPortUse({ ports: [25565], host: "node-9" })).toBeNull();
  });

  it("is a node's own when the node has the domain", async () => {
    domains["node-9"] = "n9.example.com";
    expect(await svc.findPortUse({ ports: [25565], host: "node-9" })).toEqual({ port: 25565, protocol: "tcp", by: "router" });
    expect(await svc.findPortUse({ ports: [25565] })).toBeNull();
  });
});
