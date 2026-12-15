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

/** Modrinth's project ids of proxy-protocol-support (Fabric) and haproxycompat (NeoForge). */
const FABRIC_MOD = "mfONdVnp";
const NEOFORGE_MOD = "qepfBTp0";

const RELEASE = [
  {
    id: "pvePrqOz",
    project_id: FABRIC_MOD,
    version_type: "release",
    files: [{ primary: true, filename: "proxy-protocol-support-1.1.0.jar" }],
  },
];

function answering(body: unknown, ok = true) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status: ok ? 200 : 500 }));
}

describe("a TYPE the user sets in the server's env (#138)", () => {
  // The image reads TYPE, and the user's own env wins over the panel's: the software that runs is the one TYPE names.
  it("makes the server the software TYPE names, not the one the panel's type says", async () => {
    expect(proxy.proxyKindRead(server({ serverType: "spigot" }))).toBeNull();
    expect(proxy.proxyKindRead(server({ serverType: "spigot", env: { TYPE: "PURPUR" } }))).toBe("paper");
    expect(proxy.proxyKindRead(server({ serverType: "paper", env: { TYPE: "vanilla" } }))).toBeNull();
    expect(proxy.proxyKindRead(server({ serverType: "paper", env: new Map([["TYPE", " Fabric "]]) }))).toBe("fabric");
    // A kind its owner sets on a Paper record reads the Fabric mod's switch.
    const fabric = await proxy.proxyKindFor(server({ serverType: "paper", env: { TYPE: "FABRIC" } }), answering(RELEASE));
    expect(fabric).toMatchObject({ proxy: "fabric", modFor: "fabric@1.21.1" });
    // Spigot with TYPE=PAPER gets Paper's own kind.
    expect(await proxy.proxyKindFor(server({ serverType: "spigot", env: { TYPE: "PAPER" } }), answering([]))).toEqual({
      name: "play",
      proxy: "paper",
    });
  });

  it("cannot be told when it names software the panel does not know: nothing is assumed", async () => {
    const custom = server({ serverType: "paper", env: { TYPE: "CUSTOM" } });
    expect(proxy.proxyKindRead(custom)).toBeUndefined();
    expect(await proxy.proxyKindFor(custom, answering([]))).toMatchObject({ proxy: "none", why: "loader" });
  });

  it("leaves a modpack to the loader its pack has when TYPE is the pack's own type", () => {
    for (const TYPE of ["MODRINTH", "AUTO_CURSEFORGE"]) {
      expect(proxy.proxyKindRead(server({ serverType: "modrinth", resolvedLoader: "Fabric", env: { TYPE } }))).toBe("fabric");
    }
    // The loader its settings give comes before what the pack says, for a pack only.
    expect(proxy.proxyKindRead(server({ serverType: "curseforge", resolvedLoader: "forge", proxyLoader: "NeoForge" }))).toBe("neoforge");
    expect(proxy.proxyKindRead(server({ serverType: "modrinth", resolvedLoader: undefined, proxyLoader: "fabric" }))).toBe("fabric");
    expect(proxy.proxyKindRead(server({ serverType: "modrinth", resolvedLoader: "fabric", proxyLoader: null } as never))).toBe("fabric");
    expect(proxy.proxyKindRead(server({ serverType: "paper", proxyLoader: "fabric" }))).toBe("paper");
    // A user's TYPE for a pack server is the software that runs, as for any other.
    expect(proxy.proxyKindRead(server({ serverType: "modrinth", resolvedLoader: "fabric", env: { TYPE: "NEOFORGE" } }))).toBe("neoforge");
  });
});

describe("the software that reads no PROXY kind (#138)", () => {
  // Forge reads neither the Fabric mod's switch nor NeoForge's config; NeoForge's
  // mod is not put on it. Decided so: see KIND_READ.
  it("takes Forge as reading none, and gives it none", async () => {
    expect(proxy.proxyKindRead(server({ serverType: "forge" }))).toBeNull();
    expect(await proxy.proxyKindFor(server({ serverType: "forge" }), answering([]))).toMatchObject({ proxy: "none", why: "loader" });
  });
});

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
      modVersion: "pvePrqOz",
      modFile: "proxy-protocol-support-1.1.0.jar",
      modFor: "fabric@1.21.1",
    });
    // By the project's id (a slug can change hands), and never redirected elsewhere.
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(decodeURIComponent(url)).toBe(
      `https://api.modrinth.com/v2/project/${FABRIC_MOD}/version?loaders=["fabric"]&game_versions=["1.21.1"]`,
    );
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("aethera-panel/1.0");
    expect(init.redirect).toBe("error");
  });

  it("takes an answer it cannot trust as Modrinth away: nothing of it reaches the record or the env", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const version = (over: Record<string, unknown>, file: Record<string, unknown> = {}) => [
      { ...RELEASE[0], ...over, files: [{ ...RELEASE[0].files[0], ...file }] },
    ];
    const untrusted = [
      version({ id: "abc,evil-project" }),
      version({ id: "short" }),
      version({ project_id: "AAAAAAAA" }),
      version({ project_id: undefined }),
      version({}, { filename: "essentials" }),
      version({}, { filename: "../plugins/x.jar" }),
      version({}, { filename: `${"a".repeat(200)}.jar` }),
      { versions: [] },
    ];
    for (const body of untrusted) {
      expect(await proxy.proxyKindFor(server({ serverType: "fabric" }), answering(body))).toEqual({
        name: "play",
        proxy: "none",
        why: "modrinth-away",
      });
    }
    // An answer far larger than a version list is not read to its end.
    const huge = vi.fn(async () => new Response(`[${" ".repeat(2 * 1024 * 1024)}]`, { status: 200 }));
    expect(await proxy.proxyKindFor(server({ serverType: "fabric" }), huge)).toMatchObject({ why: "modrinth-away" });
  });

  it("takes the first release, not a beta that comes before it", async () => {
    const fetchImpl = answering([
      { id: "BetaVer1", project_id: FABRIC_MOD, version_type: "beta", files: [{ primary: true, filename: "b.jar" }] },
      { id: "Release1", project_id: FABRIC_MOD, version_type: "release", files: [{ filename: "r.jar" }] },
    ]);
    expect(await proxy.proxyKindFor(server({ serverType: "fabric" }), fetchImpl)).toMatchObject({
      modVersion: "Release1",
      modFile: "r.jar",
    });
  });

  it("says no-mod when Modrinth has no release, and does not ask again for the same loader and version", async () => {
    const none = await proxy.proxyKindFor(server({ serverType: "fabric" }), answering([]));
    expect(none).toEqual({ name: "play", proxy: "none", why: "no-mod", modFor: "fabric@1.21.1" });

    const again = answering(RELEASE);
    expect(await proxy.proxyKindFor(server({ serverType: "fabric", route: none }), again)).toEqual(none);
    expect(again).not.toHaveBeenCalled();
    await proxy.proxyKindFor(server({ serverType: "fabric", version: "1.21.4", route: none }), again);
    expect(again).toHaveBeenCalledTimes(1);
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
    const fetchImpl = answering([
      { id: "HcVer001", project_id: NEOFORGE_MOD, version_type: "release", files: [{ primary: true, filename: "haproxycompat.jar" }] },
    ]);
    const route = await proxy.proxyKindFor(server({ serverType: "modrinth", resolvedLoader: "neoforge" }), fetchImpl);
    expect(route).toMatchObject({ proxy: "neoforge", modVersion: "HcVer001", modFor: "neoforge@1.21.1" });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(decodeURIComponent(url)).toContain(`/project/${NEOFORGE_MOD}/version?`);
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

  it("drops the mod it kept when the loader changed away from Fabric", async () => {
    const created = await ServerModel.create({
      name: "MC",
      projectKey: "proj",
      identifier: "mc-loader",
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 25565,
      memory: 2048,
      serverType: "paper",
      version: "1.21.1",
      route: { name: "play", proxy: "fabric", modVersion: "pvePrqOz", modFile: "p.jar", modFor: "fabric@1.21.1" },
    });

    const prepared = await proxy.prepareRoute(created);

    expect(prepared.route?.proxy).toBe("paper");
    expect((await ServerModel.findById(created._id).lean())?.route).toEqual({ name: "play", proxy: "paper" });
  });

  it("leaves a server without a route alone", async () => {
    const plain = server({ route: undefined });
    expect(await proxy.prepareRoute(plain)).toBe(plain);
  });
});

describe("routingEnv", () => {
  it("adds only the game port for none, and keeps the rest of the user's env as it is", () => {
    const env = { A: "1" };
    expect(proxy.routingEnv(server({ route: { name: "p", proxy: "none" } }), env)).toEqual({
      A: "1",
      SERVER_PORT: "25565",
      OVERRIDE_SERVER_PROPERTIES: "true",
    });
    expect(env).toEqual({ A: "1" });
  });

  it("drops the user's own entry of the PROXY mod behind a loader or datapack prefix: it is installed once (#93)", () => {
    const fabric = server({
      serverType: "fabric",
      route: { name: "p", proxy: "fabric", modVersion: "pvePrqOz" },
    });
    const users = [
      "fabric:proxy-protocol-support",
      "Fabric:mfONdVnp:abcdefgh",
      "datapack:proxy-protocol-support",
      "forge:proxy-protocol-support",
      "paper:proxy-protocol-support",
      "lithium",
      "fabric:sodium:1.0",
      // The image's optional marker, on the slug and on the id.
      "fabric:proxy-protocol-support?",
      "mfONdVnp?:beta",
      "sodium?",
    ].join(",");
    const env = proxy.routingEnv(fabric, { MODRINTH_PROJECTS: users });
    expect(env.MODRINTH_PROJECTS.split(",")).toEqual(["lithium", "fabric:sodium:1.0", "sodium?", `${FABRIC_MOD}:pvePrqOz`]);

    const neoforge = server({
      serverType: "neoforge",
      route: { name: "p", proxy: "neoforge", modVersion: "zzzzzzzz" },
    });
    const theirs = proxy.routingEnv(neoforge, { MODRINTH_PROJECTS: "neoforge:haproxycompat\nnetherportalfix" });
    expect(theirs.MODRINTH_PROJECTS.split(",")).toEqual(["netherportalfix", `${NEOFORGE_MOD}:zzzzzzzz`]);
  });
});
