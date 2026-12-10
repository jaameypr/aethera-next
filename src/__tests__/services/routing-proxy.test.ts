import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import type { IServer } from "@/lib/db/models/server";

// Modrinth is never called for real: every lookup gets a stub `fetch`.

let proxy: typeof import("@/lib/routing/proxy");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  proxy = await import("@/lib/routing/proxy");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
});

function server(overrides: Record<string, unknown> = {}): IServer {
  return {
    name: "MC",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    serverType: "paper",
    version: "1.21.1",
    route: { name: "play" },
    ...overrides,
  } as unknown as IServer;
}

const RELEASE = [
  { id: "abc", version_type: "release", files: [{ primary: true, filename: "proxy-protocol-support-1.1.0.jar" }] },
];

function answering(body: unknown, ok = true) {
  return vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response);
}

describe("proxyKindFor", () => {
  it("takes Paper 1.21.1 as paper, without a lookup", async () => {
    const fetchImpl = answering([]);
    expect(await proxy.proxyKindFor(server(), fetchImpl)).toEqual({ name: "play", proxy: "paper" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("gives Paper 1.18.2 none, for its version", async () => {
    expect(await proxy.proxyKindFor(server({ version: "1.18.2" }), answering([]))).toEqual({
      name: "play",
      proxy: "none",
      why: "version",
    });
  });

  it("gives Purpur none, for its loader", async () => {
    expect(await proxy.proxyKindFor(server({ serverType: "purpur" }), answering([]))).toMatchObject({
      proxy: "none",
      why: "loader",
    });
  });

  it("finds the PROXY mod for Fabric on Modrinth and keeps its version and file", async () => {
    const fetchImpl = answering(RELEASE);
    const route = await proxy.proxyKindFor(server({ serverType: "fabric" }), fetchImpl);

    expect(route).toEqual({
      name: "play",
      proxy: "fabric",
      modVersion: "abc",
      modFile: "proxy-protocol-support-1.1.0.jar",
      modFor: "fabric@1.21.1",
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(decodeURIComponent(url)).toBe(
      'https://api.modrinth.com/v2/project/proxy-protocol-support/version?loaders=["fabric"]&game_versions=["1.21.1"]',
    );
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("aethera-panel/1.0");
  });

  it("takes the first release, not a beta that comes before it", async () => {
    const fetchImpl = answering([
      { id: "beta", version_type: "beta", files: [{ primary: true, filename: "b.jar" }] },
      { id: "rel", version_type: "release", files: [{ filename: "r.jar" }] },
    ]);
    expect(await proxy.proxyKindFor(server({ serverType: "fabric" }), fetchImpl)).toMatchObject({
      modVersion: "rel",
      modFile: "r.jar",
    });
  });

  it("says no-mod when Modrinth has no release", async () => {
    expect(await proxy.proxyKindFor(server({ serverType: "fabric" }), answering([]))).toEqual({
      name: "play",
      proxy: "none",
      why: "no-mod",
    });
  });

  it("says modrinth-away when the lookup fails, and keeps nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const thrown = vi.fn(async () => {
      throw new Error("offline");
    });
    expect(await proxy.proxyKindFor(server({ serverType: "fabric" }), thrown as unknown as typeof fetch)).toEqual({
      name: "play",
      proxy: "none",
      why: "modrinth-away",
    });
    expect(await proxy.proxyKindFor(server({ serverType: "fabric" }), answering({}, false))).toMatchObject({
      why: "modrinth-away",
    });
  });

  it("does not look again for the same loader and version", async () => {
    const fetchImpl = answering(RELEASE);
    const kept = { name: "play", proxy: "fabric", modVersion: "old", modFile: "old.jar", modFor: "fabric@1.21.1" };
    const route = await proxy.proxyKindFor(server({ serverType: "fabric", route: kept }), fetchImpl);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(route).toEqual(kept);
  });

  it("looks again when the version changed", async () => {
    const fetchImpl = answering(RELEASE);
    const kept = { name: "play", proxy: "fabric", modVersion: "old", modFile: "old.jar", modFor: "fabric@1.20.4" };
    await proxy.proxyKindFor(server({ serverType: "fabric", route: kept }), fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("takes a Modrinth pack by the loader it resolved to", async () => {
    const route = await proxy.proxyKindFor(
      server({ serverType: "modrinth", resolvedLoader: "neoforge" }),
      answering([{ id: "hc", version_type: "release", files: [{ primary: true, filename: "haproxycompat.jar" }] }]),
    );
    expect(route).toMatchObject({ proxy: "neoforge", modVersion: "hc", modFor: "neoforge@1.21.1" });
  });
});

describe("prepareRoute", () => {
  it("stores what the lookup found on the record and returns it", async () => {
    const created = await ServerModel.create({
      name: "MC",
      projectKey: "proj",
      identifier: "mc-prep",
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 25565,
      memory: 2048,
      serverType: "paper",
      version: "1.21.1",
      route: { name: "play", proxy: "none", why: "version" },
    });

    const prepared = await proxy.prepareRoute(created);

    expect(prepared.route?.proxy).toBe("paper");
    expect(prepared.route?.why).toBeUndefined();
    const stored = await ServerModel.findById(created._id).lean();
    expect(stored?.route).toEqual({ name: "play", proxy: "paper" });
  });

  it("leaves a server without a route alone", async () => {
    const plain = server({ route: undefined });
    expect(await proxy.prepareRoute(plain)).toBe(plain);
  });
});

describe("routingEnv", () => {
  it("adds nothing for none, and keeps the user's env as it is", () => {
    const env = { A: "1" };
    expect(proxy.routingEnv(server({ route: { name: "p", proxy: "none" } }), env)).toEqual(env);
  });
});
