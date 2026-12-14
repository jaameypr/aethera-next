import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

const mockDeploy = vi.fn().mockResolvedValue({ containerId: "c-1", status: "running" });
vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn().mockResolvedValue({ deploy: mockDeploy, destroy: vi.fn() }),
  getDockerClient: vi.fn().mockResolvedValue({ getContainer: vi.fn() }),
  CONTAINER_PREFIX_MC: "aethera-mc-",
  CONTAINER_PREFIX_HYT: "aethera-hyt-",
}));
vi.mock("@pruefertit/docker-orchestrator", () => ({
  inspectContainer: vi.fn(),
  tailLogs: vi.fn(),
  checkPortAvailable: vi.fn().mockResolvedValue(true),
  stopContainer: vi.fn(),
  startContainer: vi.fn(),
}));
vi.mock("@/lib/docker/helpers", () => ({
  containerName: vi.fn(() => "aethera-mc-x"),
  deployConfigFromDoc: vi.fn(() => ({ name: "aethera-mc-x" })),
  serverEnvFromDoc: vi.fn(() => ({ EULA: "TRUE" })),
}));
vi.mock("@/lib/docker/storage", () => ({
  ensureServerDir: vi.fn().mockResolvedValue(undefined),
  getServerDataPath: vi.fn(() => "/data/run/x"),
  // A start looks whether the folder is there (a move may have set it aside).
  resolveServerDataPath: vi.fn(async () => "/data/run/x"),
  getDataDir: vi.fn(() => "/data/run"),
}));
// What a start does to server.properties is covered in server-properties.test.ts.
const mockApplyProperties = vi.fn(async (_server: unknown) => {});
vi.mock("@/lib/services/server-properties.service", () => ({
  applyPropertiesBeforeStart: (server: unknown) => mockApplyProperties(server),
}));
vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
  ROLE_SERVER_PERMISSIONS: {},
}));
vi.mock("@/lib/services/permission-grant.service", () => ({
  grantIfAbsent: vi.fn().mockResolvedValue(undefined),
}));
const mockGetLatest = vi.fn().mockResolvedValue("1.21.4");
vi.mock("@/lib/services/minecraft-version.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/minecraft-version.service")>();
  return { ...actual, getLatestRelease: mockGetLatest };
});
const mockCreateBackup = vi.fn();
vi.mock("@/lib/services/backup-strategy.service", () => ({
  createBackupWithStrategy: mockCreateBackup,
}));
// A node that is online, whose runner answers nothing but a refusal.
const NODE_ID = "65f0000000000000000000ee";
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...actual, isOnline: (id: string) => id === NODE_ID };
});
vi.mock("@/lib/nodes/remote-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/nodes/remote-host")>();
  const refuse = (): unknown =>
    new Proxy(() => {}, {
      get: (_t, key) => (key === "then" ? undefined : key === "id" ? NODE_ID : refuse()),
      apply: () => Promise.reject(new Error("not in this test")),
    });
  return { ...actual, createRemoteHost: () => refuse() };
});

let svc: typeof import("@/lib/services/server.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;
const ACTOR = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  svc = await import("@/lib/services/server.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await (await import("@/lib/db/connection")).connectDB();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await ServerModel.deleteMany({});
  mockDeploy.mockClear();
  mockGetLatest.mockClear();
  mockGetLatest.mockResolvedValue("1.21.4");
  mockCreateBackup.mockClear();
  mockApplyProperties.mockClear();
});

async function makeLatestServer(over: Record<string, unknown> = {}) {
  return ServerModel.create({
    name: "L", projectKey: "p", identifier: "l", runtime: "minecraft",
    image: "itzg/minecraft-server", tag: "java21", port: 25565, memory: 2048,
    status: "stopped", version: "latest", ...over,
  });
}

describe("beginStartServer pre-flight — first start", () => {
  it("silently resolves resolvedMinecraftVersion on first start", async () => {
    const s = await makeLatestServer(); // no resolvedMinecraftVersion yet
    await svc.beginStartServer(String(s._id), ACTOR);
    // background start runs; give it a tick
    await new Promise((r) => setTimeout(r, 50));
    const updated = await ServerModel.findById(s._id);
    expect(updated!.resolvedMinecraftVersion).toBe("1.21.4");
    // "latest" servers default to the highest supported Java (future-proof).
    expect(updated!.javaVersion).toBe("25");
  });
});

import { VersionUpdateAvailableError } from "@/lib/api/errors";

describe("beginStartServer pre-flight — update available", () => {
  it("throws VersionUpdateAvailableError when no versionAction is given", async () => {
    const s = await makeLatestServer({ resolvedMinecraftVersion: "1.21.3" });
    await expect(svc.beginStartServer(String(s._id), ACTOR)).rejects.toBeInstanceOf(
      VersionUpdateAvailableError,
    );
    // No state change occurred.
    const after = await ServerModel.findById(s._id);
    expect(after!.status).toBe("stopped");
    expect(after!.resolvedMinecraftVersion).toBe("1.21.3");
    expect(mockDeploy).not.toHaveBeenCalled();
  });

  it("with versionAction 'keep' starts on the current version unchanged", async () => {
    const s = await makeLatestServer({ resolvedMinecraftVersion: "1.21.3" });
    await svc.beginStartServer(String(s._id), ACTOR, { versionAction: "keep" });
    await new Promise((r) => setTimeout(r, 50));
    const after = await ServerModel.findById(s._id);
    expect(after!.resolvedMinecraftVersion).toBe("1.21.3");
    expect(after!.status).toBe("running");
  });

  it("fails open and starts normally when Mojang fetch fails", async () => {
    mockGetLatest.mockRejectedValueOnce(new Error("network"));
    const s = await makeLatestServer({ resolvedMinecraftVersion: "1.21.3" });
    await svc.beginStartServer(String(s._id), ACTOR);
    await new Promise((r) => setTimeout(r, 50));
    const after = await ServerModel.findById(s._id);
    expect(after!.status).toBe("running");
    expect(after!.resolvedMinecraftVersion).toBe("1.21.3");
  });
});

describe("_executeVersionUpdateAndStart via beginStartServer", () => {
  it("backs up, switches version+java, deploys, and logs the update", async () => {
    const { BackupModel } = await import("@/lib/db/models/backup");
    const s = await makeLatestServer({ resolvedMinecraftVersion: "1.21.3" });

    // The backup completes immediately (status 'completed').
    mockCreateBackup.mockImplementation(async (serverId: string) => {
      const b = await BackupModel.create({
        serverId, name: "pre-update", filename: "f.tar.gz", path: "/p/f.tar.gz",
        size: 1, components: ["world"], status: "completed", strategy: "sync",
        createdBy: ACTOR,
      });
      return b.toObject();
    });

    await svc.beginStartServer(String(s._id), ACTOR, { versionAction: "update" });
    await new Promise((r) => setTimeout(r, 100));

    const after = await ServerModel.findById(s._id);
    expect(mockCreateBackup).toHaveBeenCalledWith(
      String(s._id), expect.any(Array), ACTOR, { bypassStateGuard: true, reason: "pre-update" },
    );
    expect(after!.resolvedMinecraftVersion).toBe("1.21.4");
    // "latest" servers default to the highest supported Java (future-proof).
    expect(after!.javaVersion).toBe("25");
    expect(after!.status).toBe("running");
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    // Property changes that waited for a restart go into the file first.
    expect(mockApplyProperties).toHaveBeenCalledTimes(1);
    expect(mockApplyProperties.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeploy.mock.invocationCallOrder[0],
    );
  });
});

describe("the backup an update makes, in the project's activity", () => {
  async function updatedWith(strategy: "sync" | "async") {
    const { BackupModel } = await import("@/lib/db/models/backup");
    const { logAction } = await import("@/lib/services/project.service");
    vi.mocked(logAction).mockClear();
    const s = await makeLatestServer({ resolvedMinecraftVersion: "1.21.3" });
    let backupId = "";
    mockCreateBackup.mockImplementation(async (serverId: string) => {
      const b = await BackupModel.create({
        serverId, name: "pre-update", filename: "f.tar.gz", path: "/p/f.tar.gz",
        size: 1, components: ["world"], status: "completed", strategy,
        createdBy: ACTOR,
      });
      backupId = String(b._id);
      return b.toObject();
    });

    await svc.beginStartServer(String(s._id), ACTOR, { versionAction: "update" });
    await vi.waitFor(async () => {
      expect((await ServerModel.findById(s._id))!.status).toBe("running");
    });
    const created = vi.mocked(logAction).mock.calls.filter((call) => call[1] === "BACKUP_CREATED");
    return { serverId: String(s._id), backupId, created };
  }

  it("is logged as created here when the module made it", async () => {
    const { serverId, backupId, created } = await updatedWith("async");

    expect(created).toEqual([["p", "BACKUP_CREATED", ACTOR, { serverId, backupId, reason: "pre-update" }]]);
  });

  it("is left to the backup runner when the worker made it, which logs it with the reason", async () => {
    const { created } = await updatedWith("sync");

    expect(created).toEqual([]);
  });
});

describe("a version update of a server on a node", () => {
  it("makes its backup first, as on this machine", async () => {
    const s = await makeLatestServer({ resolvedMinecraftVersion: "1.21.3", host: NODE_ID, identifier: "n" });
    mockCreateBackup.mockImplementation(async () => {
      throw new Error("stop here");
    });

    await svc.beginStartServer(String(s._id), ACTOR, { versionAction: "update" });

    await vi.waitFor(() => expect(mockCreateBackup).toHaveBeenCalled());
    expect(mockCreateBackup).toHaveBeenCalledWith(String(s._id), expect.any(Array), ACTOR, {
      bypassStateGuard: true,
      reason: "pre-update",
    });
  });
});

describe("hard restart of a server that tracks the latest version", () => {
  // A hard restart is how a server is rebuilt for an update, so it has to
  // offer the update the same way a start does.
  const runningOnOldVersion = () =>
    makeLatestServer({
      status: "running",
      containerId: "c-0",
      resolvedMinecraftVersion: "1.21.3",
    });

  it("asks before updating, and leaves the server running until answered", async () => {
    const s = await runningOnOldVersion();

    await expect(svc.beginRecreateServer(String(s._id), ACTOR)).rejects.toBeInstanceOf(
      VersionUpdateAvailableError,
    );

    const after = await ServerModel.findById(s._id);
    expect(after!.status).toBe("running");
    expect(after!.containerId).toBe("c-0");
    expect(mockDeploy).not.toHaveBeenCalled();
  });

  it("with 'keep' rebuilds the server on the version it has", async () => {
    const s = await runningOnOldVersion();

    await svc.beginRecreateServer(String(s._id), ACTOR, { versionAction: "keep" });
    await vi.waitFor(async () => {
      expect((await ServerModel.findById(s._id))!.status).toBe("running");
    });

    const after = await ServerModel.findById(s._id);
    expect(after!.resolvedMinecraftVersion).toBe("1.21.3");
    expect(after!.containerId).toBe("c-1");
    expect(mockCreateBackup).not.toHaveBeenCalled();
  });

  it("with 'update' backs up, switches the version and rebuilds", async () => {
    const { BackupModel } = await import("@/lib/db/models/backup");
    const s = await runningOnOldVersion();
    mockCreateBackup.mockImplementation(async (serverId: string) => {
      const b = await BackupModel.create({
        serverId, name: "pre-update", filename: "f.tar.gz", path: "/p/f.tar.gz",
        size: 1, components: ["world"], status: "completed", strategy: "sync",
        createdBy: ACTOR,
      });
      return b.toObject();
    });

    await svc.beginRecreateServer(String(s._id), ACTOR, { versionAction: "update" });
    await vi.waitFor(async () => {
      expect((await ServerModel.findById(s._id))!.status).toBe("running");
    });

    const after = await ServerModel.findById(s._id);
    expect(mockCreateBackup).toHaveBeenCalledTimes(1);
    expect(after!.resolvedMinecraftVersion).toBe("1.21.4");
    expect(after!.containerId).toBe("c-1");
  });
});

describe("auto-update — backup failure", () => {
  it("sets error, leaves version unchanged, and never deploys when backup fails", async () => {
    const { BackupModel } = await import("@/lib/db/models/backup");
    const { logAction } = await import("@/lib/services/project.service");
    vi.mocked(logAction).mockClear();
    const s = await makeLatestServer({ resolvedMinecraftVersion: "1.21.3" });

    mockCreateBackup.mockImplementation(async (serverId: string) => {
      const b = await BackupModel.create({
        serverId, name: "pre-update", filename: "f.tar.gz", path: "/p/f.tar.gz",
        size: 0, components: ["world"], status: "failed", strategy: "sync",
        // As a node's runner may say it: with the path of the host, and at length.
        errorMessage: `disk full: ENOSPC, write '/srv/aethera/backups/f.tar.gz' ${"x".repeat(500)}`, createdBy: ACTOR,
      });
      return b.toObject();
    });

    await svc.beginStartServer(String(s._id), ACTOR, { versionAction: "update" });
    await new Promise((r) => setTimeout(r, 100));

    const after = await ServerModel.findById(s._id);
    expect(after!.status).toBe("error");
    expect(after!.containerStatus).toBe("pre-update backup failed");
    expect(after!.resolvedMinecraftVersion).toBe("1.21.3");
    expect(mockDeploy).not.toHaveBeenCalled();
    // Logged once, here, with why the backup failed.
    const failed = vi.mocked(logAction).mock.calls.filter((call) => call[1] === "BACKUP_FAILED");
    expect(failed).toEqual([
      [
        expect.any(String),
        "BACKUP_FAILED",
        ACTOR,
        expect.objectContaining({
          reason: "pre-update backup failed",
          error: `disk full: ENOSPC, write '<path>' ${"x".repeat(500)}`.slice(0, 400),
        }),
      ],
    ]);
  });
});

describe("a version update of a server reached by name", () => {
  // Modrinth's answer for the PROXY mod, per Minecraft version asked for.
  const lookups: string[] = [];
  beforeEach(async () => {
    lookups.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const version = JSON.parse(new URL(url).searchParams.get("game_versions") ?? "[]")[0] as string;
        lookups.push(version);
        const id = version === "1.21.4" ? "NewVer04" : "OldVer03";
        const body = [
          {
            id,
            project_id: "mfONdVnp",
            version_type: "release",
            files: [{ primary: true, filename: `proxy-protocol-support-${version}.jar` }],
          },
        ];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const { BackupModel } = await import("@/lib/db/models/backup");
    mockCreateBackup.mockImplementation(async (serverId: string) => {
      const b = await BackupModel.create({
        serverId, name: "pre-update", filename: "f.tar.gz", path: "/p/f.tar.gz",
        size: 1, components: ["world"], status: "completed", strategy: "sync",
        createdBy: ACTOR,
      });
      return b.toObject();
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const routedFabric = () =>
    makeLatestServer({
      serverType: "fabric",
      resolvedMinecraftVersion: "1.21.3",
      route: {
        name: "play",
        proxy: "fabric",
        modVersion: "OldVer03",
        modFile: "proxy-protocol-support-1.21.3.jar",
        modFor: "fabric@1.21.3",
      },
      routeKey: "local:play",
      proxySetUp: "fabric",
    });

  it("looks the PROXY mod up again for the new version, and keeps the kind it set up", async () => {
    const s = await routedFabric();

    await svc.beginStartServer(String(s._id), ACTOR, { versionAction: "update" });
    await vi.waitFor(async () => {
      expect((await ServerModel.findById(s._id))!.status).toBe("running");
    });

    expect(lookups).toEqual(["1.21.4"]);
    const after = (await ServerModel.findById(s._id).lean())!;
    expect(after.resolvedMinecraftVersion).toBe("1.21.4");
    expect(after.route).toMatchObject({
      proxy: "fabric",
      modVersion: "NewVer04",
      modFile: "proxy-protocol-support-1.21.4.jar",
      modFor: "fabric@1.21.4",
    });
    expect(after.proxySetUp).toBe("fabric");
    expect(mockDeploy).toHaveBeenCalledTimes(1);
  });

  it("is refused on a host whose runner is too old to route, before anything is deployed", async () => {
    const sync = await import("@/lib/routing/routes-sync");
    vi.spyOn(sync, "hostRouting").mockResolvedValue("needs-update");
    const s = await routedFabric();

    await svc.beginStartServer(String(s._id), ACTOR, { versionAction: "update" });
    await vi.waitFor(async () => {
      expect((await ServerModel.findById(s._id))!.status).toBe("error");
    });

    expect(mockDeploy).not.toHaveBeenCalled();
    expect(lookups).toEqual([]);
  });
});
