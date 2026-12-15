import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// ---------------------------------------------------------------------------
// Mock docker-orchestrator before any imports that use it
// ---------------------------------------------------------------------------

const mockDeploy = vi.fn().mockResolvedValue({ containerId: "container-123", status: "running" });
const mockDestroy = vi.fn().mockResolvedValue(undefined);
const mockHealth = vi.fn().mockReturnValue({
  daemon: "connected",
  circuit: "closed",
  activeStreams: 0,
  pendingOperations: 0,
});

const mockOrchestrator = {
  deploy: mockDeploy,
  destroy: mockDestroy,
  health: mockHealth,
  presets: { register: vi.fn() },
  attach: {
    console: vi.fn(),
    send: vi.fn(),
  },
};

// A stand-in for the Docker client: the containers that exist, by id.
interface FakeContainer {
  running: boolean;
  exitCode?: number;
  /** The settings fingerprint the container was created with */
  config?: string;
  /** The env it was given beyond its image's own ("NAME=value") */
  env?: string[];
}
const containers = new Map<string, FakeContainer>();
/** What the image itself sets: a container has it whatever it was given. */
const IMAGE_ENV = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "UID=1000", "GID=1000", "TYPE=VANILLA"];
const mockRemove = vi.fn();

function notFound(): Error {
  return Object.assign(new Error("no such container"), { statusCode: 404 });
}

const fakeDocker = {
  getContainer: (id: string) => ({
    inspect: async () => {
      const c = containers.get(id);
      if (!c) throw notFound();
      return {
        State: {
          Running: c.running,
          ExitCode: c.exitCode ?? 0,
          OOMKilled: false,
          Status: c.running ? "running" : "exited",
          StartedAt: new Date(Date.now() - 5_000).toISOString(),
        },
        Image: "sha256:image",
        Config: {
          Labels: c.config ? { "aethera.config": c.config } : {},
          Env: [...IMAGE_ENV, ...(c.env ?? [])],
        },
      };
    },
    stop: async () => {
      const c = containers.get(id);
      if (!c) throw notFound();
      c.running = false;
    },
    // The host's stop sends the container its stop signal: it ends on it.
    kill: async ({ signal }: { signal: string }) => {
      const c = containers.get(id);
      if (!c) throw notFound();
      if (!c.running) throw Object.assign(new Error("container is not running"), { statusCode: 409 });
      await mockStopSignal(fakeDocker, id, signal);
    },
    remove: async (options?: { force?: boolean }) => {
      mockRemove(id);
      // As Docker: a running container is removed only by force.
      if (containers.get(id)?.running && !options?.force) {
        throw Object.assign(new Error("You cannot remove a running container. Stop the container before attempting removal or force remove"), {
          statusCode: 409,
        });
      }
      if (!containers.delete(id)) throw notFound();
    },
  }),
  getImage: (_id: string) => ({ inspect: async () => ({ Config: { Env: IMAGE_ENV } }) }),
  listContainers: async () => [],
};

const mockStartContainer = vi.fn(async (_docker: unknown, id: string) => {
  const c = containers.get(id);
  if (!c) throw Object.assign(new Error("not found"), { code: "CONTAINER_NOT_FOUND" });
  c.running = true;
});
/** The stop signal reaching a container (a kill with it, as the host's stop sends it). */
const mockStopSignal = vi.fn(async (_docker: unknown, id: string, _signal?: string) => {
  const c = containers.get(id);
  if (!c) throw Object.assign(new Error("not found"), { code: "CONTAINER_NOT_FOUND" });
  c.running = false;
});

vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn().mockResolvedValue(mockOrchestrator),
  getDockerClient: vi.fn(async () => fakeDocker),
  CONTAINER_PREFIX_MC: "aethera-mc-",
  CONTAINER_PREFIX_HYT: "aethera-hyt-",
}));

vi.mock("@pruefertit/docker-orchestrator", async (importOriginal) => {
  const real = await importOriginal<typeof import("@pruefertit/docker-orchestrator")>();
  return {
    startContainer: (docker: unknown, id: string) => mockStartContainer(docker, id),
    listContainers: vi.fn().mockResolvedValue([]),
    tailLogs: vi.fn().mockResolvedValue([]),
    checkPortAvailable: vi.fn().mockResolvedValue(true),
    createClient: vi.fn(),
    createOrchestrator: vi.fn(),
    definePreset: vi.fn(),
    // The library's errors are its own: a stop says them as Docker's stop did.
    ContainerAlreadyStoppedError: real.ContainerAlreadyStoppedError,
    ContainerNotFoundError: real.ContainerNotFoundError,
  };
});

// What the server's settings currently hash to. Change it to simulate the
// user editing memory, version, mods, ...
let settings = "settings-v1";

vi.mock("@/lib/docker/helpers", () => ({
  containerName: vi.fn((server: { runtime: string; identifier: string }) =>
    `aethera-${server.runtime === "minecraft" ? "mc" : "hyt"}-${server.identifier}`,
  ),
  deployConfigFromDoc: vi.fn(() => ({
    name: "aethera-mc-test",
    image: "itzg/minecraft-server",
    tag: "stable",
    env: { EULA: "TRUE" },
    mounts: [],
    labels: { "aethera.config": settings },
    ports: [],
  })),
  serverEnvFromDoc: vi.fn(() => ({ EULA: "TRUE" })),
}));

vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/docker/storage", () => ({
  ensureServerDir: vi.fn().mockResolvedValue(undefined),
  deleteServerDir: vi.fn().mockResolvedValue(undefined),
  getServerDataPath: vi.fn((id: string) => `/data/run/${id}`),
  // A start looks whether the folder is there (a move may have set it aside).
  resolveServerDataPath: vi.fn(async (projectKey: string, identifier: string) => `/data/run/${projectKey}-${identifier}`),
  getDataDir: vi.fn(() => "/data/run"),
  getBackupDir: vi.fn(() => "/data/backup"),
  getUploadDir: vi.fn(() => "/data/upload"),
}));

vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}));

// What a start does to server.properties has its own tests
// (server-properties.test.ts). Here: that it is asked to, and when.
const mockApplyProperties = vi.fn(async (_server: unknown) => {});
vi.mock("@/lib/services/server-properties.service", () => ({
  applyPropertiesBeforeStart: (server: unknown) => mockApplyProperties(server),
}));

vi.mock("@/lib/services/minecraft-version.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/minecraft-version.service")>();
  return { ...actual, getLatestRelease: vi.fn().mockResolvedValue("1.21.4") };
});

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let serverService: typeof import("@/lib/services/server.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;

let mongo: MongoMemoryServer;
const ACTOR_ID = new mongoose.Types.ObjectId().toString();
const PROJECT_KEY = "test-project";

beforeAll(async () => {
  // Reset any cached mongoose connection from other test files
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  serverService = await import("@/lib/services/server.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;

  // Create test project
  await (await import("@/lib/db/connection")).connectDB();
  await ProjectModel.create({
    name: "Test Project",
    key: PROJECT_KEY,
    owner: ACTOR_ID,
    members: [],
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let deployed = 0;

beforeEach(async () => {
  await ServerModel.deleteMany({});
  containers.clear();
  settings = "settings-v1";
  deployed = 0;

  mockDeploy.mockReset();
  mockDeploy.mockImplementation(async () => {
    deployed += 1;
    const containerId = deployed === 1 ? "container-123" : `container-${deployed}`;
    containers.set(containerId, { running: true, config: settings });
    return { containerId, status: "running" };
  });
  mockDestroy.mockReset();
  mockDestroy.mockImplementation(async (id: string) => {
    if (!containers.delete(id)) {
      throw Object.assign(new Error("not found"), { code: "CONTAINER_NOT_FOUND" });
    }
  });
  mockStartContainer.mockClear();
  mockStopSignal.mockClear();
  mockRemove.mockClear();
  (await import("@/lib/docker/kept-container")).forgetGivenEnv();
  mockApplyProperties.mockClear();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function createTestServer(overrides: Record<string, unknown> = {}) {
  return serverService.createServer(
    PROJECT_KEY,
    {
      name: "Test MC",
      identifier: "test-mc",
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 25565,
      memory: 2048,
      ...overrides,
    },
    ACTOR_ID,
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createServer", () => {
  it("creates a server document in the database", async () => {
    const server = await createTestServer();

    expect(server.name).toBe("Test MC");
    expect(server.identifier).toBe("test-mc");
    expect(server.runtime).toBe("minecraft");
    expect(server.status).toBe("stopped");
    expect(server.projectKey).toBe(PROJECT_KEY);
  });

  it("does not start the container on creation", async () => {
    await createTestServer();
    expect(mockDeploy).not.toHaveBeenCalled();
  });

  it("takes only a server's settings from the request, not the panel's own fields", async () => {
    // The request used to be stored as it came in: a server could be created
    // pointing at any container on the host.
    const server = await createTestServer({
      containerId: "some-other-container",
      containerStatus: "running",
      startOnBoot: true,
      crash: { count: 1, firstAt: new Date(), lastAt: new Date(), lastExitCode: 1 },
    });

    const stored = await ServerModel.findById(server._id).lean();
    expect(stored?.containerId).toBeUndefined();
    expect(stored?.containerStatus).toBeUndefined();
    expect(stored?.crash).toBeUndefined();
    expect(stored?.startOnBoot).toBe(false);
  });

  it("keeps the limits a blueprint puts on the server", async () => {
    const server = await createTestServer({ maxRamMb: 4096, maxCpus: 2, maxBackupStorageGb: 10 });

    expect(server).toMatchObject({ maxRamMb: 4096, maxCpus: 2, maxBackupStorageGb: 10 });
  });
});

describe("getServer", () => {
  it("returns a server by ID", async () => {
    const created = await createTestServer();
    const found = await serverService.getServer(String(created._id));

    expect(found).not.toBeNull();
    expect(found!.name).toBe("Test MC");
  });

  it("returns null for non-existent ID", async () => {
    const id = new mongoose.Types.ObjectId().toString();
    const result = await serverService.getServer(id);
    expect(result).toBeNull();
  });
});

describe("startServer", () => {
  it("deploys via orchestrator and updates DB", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);

    const result = await serverService.startServer(serverId, ACTOR_ID);

    expect(result.containerId).toBe("container-123");
    expect(mockDeploy).toHaveBeenCalledTimes(1);

    // Check DB was updated
    const updated = await serverService.getServer(serverId);
    expect(updated!.containerId).toBe("container-123");
    expect(updated!.status).toBe("running");
  });
});

describe("stopServer", () => {
  it("destroys container via orchestrator and updates DB", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);

    // Start first
    await serverService.startServer(serverId, ACTOR_ID);
    mockDeploy.mockClear();

    // Stop
    await serverService.stopServer(serverId, ACTOR_ID);

    expect(mockDestroy).toHaveBeenCalledTimes(1);

    const updated = await serverService.getServer(serverId);
    expect(updated!.status).toBe("stopped");
  });
});

describe("deleteServer", () => {
  it("removes the server from the database", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);

    await serverService.deleteServer(serverId, ACTOR_ID);

    const found = await serverService.getServer(serverId);
    expect(found).toBeNull();
  });

  it("stops a running container before deleting", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);

    await serverService.deleteServer(serverId, ACTOR_ID);

    expect(mockDestroy).toHaveBeenCalled();
  });

  it("removes the container a stopped server still has", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    await serverService.softStopServer(serverId, ACTOR_ID);
    expect((await serverService.getServer(serverId))!.status).toBe("stopped");

    await serverService.deleteServer(serverId, ACTOR_ID);

    expect(mockDestroy).toHaveBeenCalledWith("container-123", expect.anything());
  });
});

async function waitForStatus(serverId: string, status: string) {
  await vi.waitFor(async () => {
    expect((await serverService.getServer(serverId))!.status).toBe(status);
  });
}

describe("stopping a server", () => {
  it("gives the server time to save before Docker kills it", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);

    await serverService.stopServer(serverId, ACTOR_ID);

    expect(mockDestroy).toHaveBeenCalledWith("container-123", { timeout: 70 });
  });

  it("ends as stopped when the container is already gone", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    containers.clear(); // removed behind the panel's back

    await serverService.stopServer(serverId, ACTOR_ID);

    const updated = await serverService.getServer(serverId);
    expect(updated!.status).toBe("stopped");
    expect(updated!.containerId).toBeUndefined();
  });

  it("accepts one stop request and rejects a second one while it runs", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);

    let finishDestroy!: () => void;
    mockDestroy.mockImplementation(
      (id: string) =>
        new Promise<void>((resolve) => {
          finishDestroy = () => {
            containers.delete(id);
            resolve();
          };
        }),
    );

    await serverService.beginStopServer(serverId, ACTOR_ID);
    expect((await serverService.getServer(serverId))!.status).toBe("stopping");

    await expect(serverService.beginStopServer(serverId, ACTOR_ID)).rejects.toThrow(
      "Server cannot be stopped from state: stopping",
    );
    expect(mockDestroy).toHaveBeenCalledTimes(1);

    // A status check in the meantime sees the container still running, and
    // must not report the server as running again.
    expect((await serverService.getServerStatus(serverId)).status).toBe("stopping");

    finishDestroy();
    await waitForStatus(serverId, "stopped");
  });

  it("keeps the container on a soft stop", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);

    const { getLocalHost } = await import("@/lib/hosts");
    const stop = vi.spyOn(getLocalHost().containers, "stop");

    await serverService.softStopServer(serverId, ACTOR_ID);

    // With the stop's patience, and its signal: the world is saved first.
    expect(stop).toHaveBeenCalledWith("container-123", 70);
    stop.mockRestore();
    expect(mockStopSignal).toHaveBeenCalledWith(expect.anything(), "container-123", "SIGTERM");
    expect(mockDestroy).not.toHaveBeenCalled();
    const updated = await serverService.getServer(serverId);
    expect(updated!.status).toBe("stopped");
    expect(updated!.containerId).toBe("container-123");
  });

  it("does not keep a container on a soft stop that was made from settings changed since", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    settings = "settings-v2"; // e.g. more memory, saved while it ran

    await serverService.softStopServer(serverId, ACTOR_ID);

    // A node's runner would start it as it is when the node boots.
    expect(mockRemove).toHaveBeenCalledWith("container-123");
    expect(containers.has("container-123")).toBe(false);
    const updated = await serverService.getServer(serverId);
    expect(updated!.status).toBe("stopped");
    expect(updated!.containerId).toBeFalsy();
  });

  it("takes a start that is still in progress down again", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);

    // The user stops the server while its container is being deployed.
    mockDeploy.mockImplementation(async () => {
      containers.set("late-container", { running: true, config: settings });
      await ServerModel.updateOne({ _id: serverId }, { $set: { status: "stopping" } });
      return { containerId: "late-container", status: "running" };
    });

    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toThrow(
      "Start was cancelled",
    );

    expect(mockDestroy).toHaveBeenCalledWith("late-container", { timeout: 70 });
    expect((await serverService.getServer(serverId))!.status).toBe("stopping");
  });
});

describe("starting a server that still has a container", () => {
  async function softStopped() {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    await serverService.softStopServer(serverId, ACTOR_ID);
    mockDeploy.mockClear();
    return serverId;
  }

  it("starts that container again when the settings are unchanged", async () => {
    const serverId = await softStopped();

    const result = await serverService.startServer(serverId, ACTOR_ID);

    expect(result.containerId).toBe("container-123");
    expect(mockStartContainer).toHaveBeenCalledTimes(1);
    expect(mockDeploy).not.toHaveBeenCalled();
    expect((await serverService.getServer(serverId))!.status).toBe("running");
  });

  it("replaces the container when the settings were changed", async () => {
    const serverId = await softStopped();
    settings = "settings-v2"; // e.g. more memory

    const result = await serverService.startServer(serverId, ACTOR_ID);

    // The old container would have come back with the old settings.
    expect(mockStartContainer).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith("container-123");
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect(result.containerId).toBe("container-2");
    expect((await serverService.getServer(serverId))!.containerId).toBe("container-2");
  });

  it("deploys a new container when the old one is gone", async () => {
    const serverId = await softStopped();
    containers.clear();

    const result = await serverService.startServer(serverId, ACTOR_ID);

    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect(result.containerId).toBe("container-2");
  });

  it("treats a container that is already running as started", async () => {
    const serverId = await softStopped();
    mockStartContainer.mockRejectedValueOnce(
      Object.assign(new Error("already started"), { code: "CONTAINER_ALREADY_RUNNING" }),
    );

    await serverService.startServer(serverId, ACTOR_ID);

    expect((await serverService.getServer(serverId))!.status).toBe("running");
  });

  it("clears the record of earlier crashes", async () => {
    const serverId = await softStopped();
    await ServerModel.updateOne(
      { _id: serverId },
      {
        $set: {
          status: "error",
          containerStatus: "crashed (exit 1), 3 times in a row — stopped",
          crash: { count: 3, firstAt: new Date(), lastAt: new Date(), lastExitCode: 1, halted: true },
        },
      },
    );

    await serverService.startServer(serverId, ACTOR_ID);

    const updated = await serverService.getServer(serverId);
    expect(updated!.status).toBe("running");
    expect(updated!.crash).toBeUndefined();
  });
});

describe("restarting a server", () => {
  async function running() {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    mockDeploy.mockClear();
    return serverId;
  }

  it("a normal restart stops the server and starts the same container again", async () => {
    const serverId = await running();
    const { getLocalHost } = await import("@/lib/hosts");
    const stop = vi.spyOn(getLocalHost().containers, "stop");

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "running");

    // Stopped with the same patience as a stop: the world is saved first.
    expect(stop).toHaveBeenCalledWith("container-123", 70);
    stop.mockRestore();
    expect(mockStopSignal).toHaveBeenCalledWith(expect.anything(), "container-123", "SIGTERM");
    expect(mockStartContainer).toHaveBeenCalledTimes(1);
    expect(mockDestroy).not.toHaveBeenCalled();
    expect(mockDeploy).not.toHaveBeenCalled();
    expect((await serverService.getServer(serverId))!.containerId).toBe("container-123");
  });

  it("a normal restart still applies settings that were changed", async () => {
    const serverId = await running();
    settings = "settings-v2"; // e.g. more memory

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "running");

    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect((await serverService.getServer(serverId))!.containerId).toBe("container-2");
  });

  it("a hard restart removes the container and builds a new one", async () => {
    const serverId = await running();

    await serverService.beginRecreateServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "running");

    expect(mockDestroy).toHaveBeenCalledWith("container-123", { timeout: 70 });
    expect(mockStartContainer).not.toHaveBeenCalled();
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect((await serverService.getServer(serverId))!.containerId).toBe("container-2");
  });

  it("refuses to restart a server that is not running", async () => {
    const server = await createTestServer();

    await expect(
      serverService.beginRestartServer(String(server._id), ACTOR_ID),
    ).rejects.toThrow("Server cannot be restarted from state: stopped");
  });

  it("accepts one restart and rejects a second click while it runs", async () => {
    const serverId = await running();
    let finishStop!: () => void;
    mockStopSignal.mockImplementationOnce(
      (_docker: unknown, id: string) =>
        new Promise<void>((resolve) => {
          finishStop = () => {
            containers.get(id)!.running = false;
            resolve();
          };
        }),
    );

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await expect(serverService.beginRestartServer(serverId, ACTOR_ID)).rejects.toThrow(
      "Server cannot be restarted from state: stopping",
    );

    finishStop();
    await waitForStatus(serverId, "running");
    expect(mockStartContainer).toHaveBeenCalledTimes(1);
  });

  it("ends as an error, with the reason, when the server cannot be stopped", async () => {
    const serverId = await running();
    // Refused while it runs: a failure the stop does not ride out, as it
    // does one Docker may get over.
    mockStopSignal.mockRejectedValueOnce(
      Object.assign(new Error("Docker refused the stop signal"), { statusCode: 409 }),
    );

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "error");

    expect((await serverService.getServer(serverId))!.containerStatus).toBe("Docker refused the stop signal");
    expect(mockStartContainer).not.toHaveBeenCalled();
  });

  it("builds a new container when the old one disappeared", async () => {
    const serverId = await running();
    containers.clear(); // removed behind the panel's back

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "running");

    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect((await serverService.getServer(serverId))!.containerId).toBe("container-2");
  });

  it("stays down when a backup started while the server was shutting down", async () => {
    const { BackupModel } = await import("@/lib/db/models/backup");
    const serverId = await running();
    mockStopSignal.mockImplementationOnce(async (_docker: unknown, id: string) => {
      containers.get(id)!.running = false;
      await BackupModel.create({
        serverId, name: "nightly", filename: "f.tar.gz", path: "/p/f.tar.gz",
        size: 0, components: ["world"], status: "pending", strategy: "sync",
        createdBy: ACTOR_ID,
      });
    });

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "stopped");

    // The backup needs the server down. The container is kept for the next start.
    expect(mockStartContainer).not.toHaveBeenCalled();
    expect((await serverService.getServer(serverId))!.containerId).toBe("container-123");
    await BackupModel.deleteMany({});
  });

  it("does not keep a container that holds a dropped env key when a backup ends the restart", async () => {
    const { BackupModel } = await import("@/lib/db/models/backup");
    const serverId = await running();
    containers.get("container-123")!.env = ["LD_PRELOAD=/data/x.so"];
    mockStopSignal.mockImplementationOnce(async (_docker: unknown, id: string) => {
      containers.get(id)!.running = false;
      await BackupModel.create({
        serverId, name: "nightly", filename: "f.tar.gz", path: "/p/f.tar.gz",
        size: 0, components: ["world"], status: "pending", strategy: "sync",
        createdBy: ACTOR_ID,
      });
    });

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "stopped");

    expect(mockStartContainer).not.toHaveBeenCalled();
    expect(containers.has("container-123")).toBe(false);
    expect((await serverService.getServer(serverId))!.containerId).toBeFalsy();
    await BackupModel.deleteMany({});
  });
});

describe("a failed start", () => {
  it("is reported as an error with the reason", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    mockDeploy.mockRejectedValueOnce(new Error("pull access denied"));

    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toThrow("pull access denied");

    const updated = await serverService.getServer(serverId);
    expect(updated!.status).toBe("error");
    expect(updated!.containerStatus).toBe("pull access denied");
  });

  it("cannot be started twice at the same time", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);

    const results = await Promise.allSettled([
      serverService.startServer(serverId, ACTOR_ID),
      serverService.startServer(serverId, ACTOR_ID),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(mockDeploy).toHaveBeenCalledTimes(1);
  });
});

describe("getServerStatus", () => {
  it("reports a running server with its uptime", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);

    const status = await serverService.getServerStatus(serverId);

    expect(status.status).toBe("running");
    expect(status.uptime).toBeGreaterThan(0);
    expect(status.scheduledRestart).toBeUndefined();
  });

  it("carries the restart that is planned for the server", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    const at = new Date(Date.now() + 30 * 60_000);
    await ServerModel.updateOne(
      { _id: serverId },
      {
        $set: {
          scheduledRestart: {
            at,
            hard: true,
            announce: true,
            message: "Installing an update",
            locale: "en",
            createdBy: ACTOR_ID,
          },
        },
      },
    );

    const status = await serverService.getServerStatus(serverId);

    // Who planned it, and in which language, is nothing the page needs.
    expect(status.scheduledRestart).toEqual({
      at: at.toISOString(),
      hard: true,
      announce: true,
      message: "Installing an update",
    });
  });

  it("keeps a crashed server in error, with the reason, instead of calling it stopped", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    containers.get("container-123")!.running = false;
    containers.get("container-123")!.exitCode = 1;

    const first = await serverService.getServerStatus(serverId);
    const second = await serverService.getServerStatus(serverId);

    expect(first).toMatchObject({ status: "error", containerStatus: "crashed (exit 1)" });
    expect(second).toMatchObject({ status: "error", containerStatus: "crashed (exit 1)" });
  });

  it("includes the crash record", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    const lastAt = new Date();
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { crash: { count: 2, firstAt: lastAt, lastAt, lastExitCode: 1 } } },
    );

    const status = await serverService.getServerStatus(serverId);

    expect(status.crash).toEqual({
      count: 2,
      lastAt: lastAt.toISOString(),
      lastExitCode: 1,
      halted: false,
      limit: 3,
    });
  });

  it("leaves out a crash that is long past", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    const lastAt = new Date(Date.now() - 60 * 60_000);
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { crash: { count: 1, firstAt: lastAt, lastAt, lastExitCode: 1 } } },
    );

    expect((await serverService.getServerStatus(serverId)).crash).toBeUndefined();
  });
});

describe("changing a server's settings", () => {
  // What the settings page and the API accept from a user. The update used to
  // be handed to the database as it came in, so whoever may edit a server's
  // settings could also write the fields below.
  type Patch = Parameters<typeof serverService.updateServer>[1];
  const update = (serverId: string, patch: Record<string, unknown>) =>
    serverService.updateServer(serverId, patch as Patch);

  it("stores what a user may change", async () => {
    const server = await createTestServer();

    const updated = await update(server._id.toString(), {
      name: "Renamed",
      memory: 4096,
      javaArgs: "-XX:+UseG1GC",
      startOnBoot: true,
    });

    expect(updated).toMatchObject({
      name: "Renamed",
      memory: 4096,
      javaArgs: "-XX:+UseG1GC",
      startOnBoot: true,
    });
  });

  it.each([
    // Another container on the host: the next stop or console command would hit it.
    ["containerId", "some-other-container"],
    // The limits a blueprint puts on the server.
    ["maxRamMb", 999_999],
    ["maxCpus", 64],
    ["maxBackupStorageGb", 9_999],
    // Whose server it is, and who may do what with it.
    ["projectKey", "someone-elses-project"],
    ["access", [{ userId: new mongoose.Types.ObjectId().toString(), permissions: ["server.settings"] }]],
    // Where its files are.
    ["identifier", "another-server"],
    // What only the panel knows.
    ["status", "running"],
    ["containerStatus", "running"],
  ])("refuses to change %s", async (field, value) => {
    const server = await createTestServer();
    const serverId = server._id.toString();
    const before = await ServerModel.findById(serverId).lean();

    await expect(update(serverId, { name: "Renamed", [field]: value })).rejects.toThrow(
      `cannot be changed: ${field}`,
    );

    // Nothing of the request was stored, the allowed part included.
    expect(await ServerModel.findById(serverId).lean()).toEqual(before);
  });

  it("takes a loader of a modpack only as a plain loader name, and stores it (#138)", async () => {
    const server = await createTestServer();
    const serverId = server._id.toString();

    for (const bad of ["fabric; rm -rf /", "FABRIC\nX=1", "", "a".repeat(40), 5]) {
      await expect(update(serverId, { resolvedLoader: bad }), String(bad)).rejects.toThrow(/loader/i);
    }
    await update(serverId, { resolvedLoader: "neoforge" });
    expect((await ServerModel.findById(serverId).lean())!.resolvedLoader).toBe("neoforge");
  });

  it("keeps the loader set for the PROXY protocol apart from the pack's own, which the install is made from (#138)", async () => {
    const { serverEnvFromDoc } = await vi.importActual<typeof import("@/lib/docker/helpers")>("@/lib/docker/helpers");
    const server = await createTestServer();
    const serverId = server._id.toString();
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { serverType: "curseforge", packReference: { source: "curseforge", slug: "pack" }, resolvedLoader: "forge" } },
    );
    const envNow = async () => serverEnvFromDoc((await ServerModel.findById(serverId).lean())! as never);
    const installed = await envNow();
    expect(installed.CF_MODPACK_LOADER).toBe("FORGE");

    for (const bad of ["fabric; rm -rf /", "FABRIC\nX=1", "", "a".repeat(40), 5, { $ne: 1 }]) {
      await expect(update(serverId, { proxyLoader: bad }), String(bad)).rejects.toThrow(/loader/i);
    }
    const { configRevision = 0 } = (await ServerModel.findById(serverId).lean())!;
    await update(serverId, { proxyLoader: "neoforge" });
    expect(await ServerModel.findById(serverId).lean()).toMatchObject({
      proxyLoader: "neoforge",
      resolvedLoader: "forge",
      // The container is made with the kind it gives.
      configRevision: configRevision + 1,
    });
    expect(await envNow()).toEqual(installed);

    // Taken back: what the pack says counts again.
    await update(serverId, { proxyLoader: null });
    expect((await ServerModel.findById(serverId).lean())!.proxyLoader ?? null).toBeNull();
  });

  it("refuses database operators", async () => {
    const server = await createTestServer();
    const serverId = server._id.toString();

    await expect(
      update(serverId, { $set: { containerId: "some-other-container" } }),
    ).rejects.toThrow("cannot be changed: $set");

    expect((await ServerModel.findById(serverId).lean())?.containerId).toBeUndefined();
  });

  it("still refuses a change of memory beyond the blueprint's limit", async () => {
    const server = await createTestServer();
    const serverId = server._id.toString();
    await ServerModel.updateOne({ _id: serverId }, { $set: { maxRamMb: 4096 } });

    await expect(update(serverId, { memory: 8192 })).rejects.toThrow("RAM exceeds blueprint limit");
  });

});

// A container keeps the memory, version and port it was created with, so a
// change made while the server runs cannot take effect at once. It is stored
// and waits for the next restart, which builds a new container from it.
describe("settings changed while the server is running", () => {
  type Patch = Parameters<typeof serverService.updateServer>[1];
  const update = (serverId: string, patch: Record<string, unknown>) =>
    serverService.updateServer(serverId, patch as Patch);
  const restartPending = async (serverId: string) =>
    (await serverService.getServerStatus(serverId)).restartPending;

  async function running(overrides: Record<string, unknown> = {}) {
    const server = await createTestServer(overrides);
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    mockDeploy.mockClear();
    return serverId;
  }

  it("are stored, and wait for the next restart", async () => {
    const serverId = await running();
    expect(await restartPending(serverId)).toBe(false);

    const updated = await update(serverId, { memory: 4096 });

    expect(updated.memory).toBe(4096);
    expect(await restartPending(serverId)).toBe(true);
  });

  it("are applied by a normal restart, after which nothing waits", async () => {
    const serverId = await running();
    await update(serverId, { memory: 4096 });
    settings = "settings-v2"; // what the new memory hashes to

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "running");

    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect(await restartPending(serverId)).toBe(false);
  });

  it("need no restart when only the name or 'start with the host' changed", async () => {
    const serverId = await running();

    await update(serverId, { name: "Renamed", startOnBoot: true });

    expect(await restartPending(serverId)).toBe(false);
  });

  it("need no restart when the same values are saved again", async () => {
    const serverId = await running({ javaArgs: "-XX:+UseG1GC" });

    // The settings page sends every field on save, changed or not.
    await update(serverId, {
      name: "Renamed",
      memory: 2048,
      port: 25565,
      tag: "stable",
      javaArgs: "-XX:+UseG1GC",
    });

    expect(await restartPending(serverId)).toBe(false);
  });

  it("wait for nothing on a stopped server: its next start uses them", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);

    await update(serverId, { memory: 4096 });
    expect(await restartPending(serverId)).toBe(false);

    await serverService.startServer(serverId, ACTOR_ID);
    expect(await restartPending(serverId)).toBe(false);
  });

  it("still wait when they were saved while the server was coming up", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    // Saved after the start had read the settings, before the container ran.
    mockDeploy.mockImplementationOnce(async () => {
      await update(serverId, { memory: 4096 });
      containers.set("container-123", { running: true, config: settings });
      return { containerId: "container-123", status: "running" };
    });

    await serverService.startServer(serverId, ACTOR_ID);

    expect(await restartPending(serverId)).toBe(true);
  });

  it("still cannot exceed the blueprint's limit", async () => {
    const serverId = await running();
    await ServerModel.updateOne({ _id: serverId }, { $set: { maxRamMb: 4096 } });

    await expect(update(serverId, { memory: 8192 })).rejects.toThrow("RAM exceeds blueprint limit");
    expect(await restartPending(serverId)).toBe(false);
  });
});

// The panel drops env keys that run code as root before the game starts
// (reserved-env), and names that are not plain. A container made before keeps
// them for as long as it lives: Docker's own restarts of it, a node's start
// after its boot and the image's healthcheck run with them. The panel's next
// start makes it anew: its stamp was taken over an env that held them. Until
// then the server's page says so.
describe("a container that holds env keys the panel now drops", () => {
  const envOutdated = async (serverId: string) => (await serverService.getServerStatus(serverId)).envOutdated;

  /**
   * A running server whose container was given `env` beyond its image's own,
   * as one made before the panel refused such keys was. The record is set to
   * `fields`: it may say anything by now (the env saved again, without them).
   */
  async function runningWith(env: string[], fields: Record<string, unknown> = {}) {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    containers.get("container-123")!.env = env;
    if (Object.keys(fields).length > 0) await ServerModel.updateOne({ _id: serverId }, { $set: fields });
    mockDeploy.mockClear();
    mockStartContainer.mockClear();
    mockRemove.mockClear();
    return serverId;
  }

  /** Whether any container on the host still holds `entry`. */
  const anyHolds = (entry: string) => [...containers.values()].some((c) => c.env?.includes(entry));

  it.each(["LD_PRELOAD=/data/x.so", "BASH_ENV=/data/x.sh", "PATH=/data:/usr/bin", "UID=0"])(
    "is reported while it runs with %s, though the record no longer holds it",
    async (entry) => {
      const serverId = await runningWith(["EULA=TRUE", entry], { env: { MOTD: "Hi" } });

      expect(await envOutdated(serverId)).toBe(true);
    },
  );

  it("is not reported for what the image or the panel sets, though the record still holds a dropped key", async () => {
    // The image's own PATH and UID, the panel's own UID and SKIP_SUDO, a key
    // in lower case (no loader reads it), and other settings waiting.
    const serverId = await runningWith(["EULA=TRUE", "UID=1000", "SKIP_SUDO=false", "ld_preload=x"], {
      env: { LD_PRELOAD: "/data/x.so" },
    });
    settings = "settings-v2";

    expect(await envOutdated(serverId)).toBe(false);
  });

  it("is made anew by a normal restart, even when made from the settings as they are", async () => {
    const serverId = await runningWith(["LD_PRELOAD=/data/x.so"]);

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "running");

    // Not started again as it was: removed, and a new one made.
    expect(mockStartContainer).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith("container-123");
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect(anyHolds("LD_PRELOAD=/data/x.so")).toBe(false);
    expect(await envOutdated(serverId)).toBe(false);
  });

  it("does not survive a soft stop: a node's runner would start it as it is when the node boots", async () => {
    const serverId = await runningWith(["LD_PRELOAD=/data/x.so"]);

    await serverService.softStopServer(serverId, ACTOR_ID);

    expect(mockRemove).toHaveBeenCalledWith("container-123");
    expect(anyHolds("LD_PRELOAD=/data/x.so")).toBe(false);
    const stopped = await serverService.getServer(serverId);
    expect(stopped!.status).toBe("stopped");
    expect(stopped!.containerId).toBeFalsy();
    expect(await envOutdated(serverId)).toBe(false);

    // The next start makes it anew.
    await serverService.startServer(serverId, ACTOR_ID);
    expect(mockStartContainer).not.toHaveBeenCalled();
    expect(mockDeploy).toHaveBeenCalledTimes(1);
  });

  it("is not reported when the host cannot tell, as a runner from before the order cannot", async () => {
    const serverId = await runningWith(["LD_PRELOAD=/data/x.so"]);
    const hosts = await import("@/lib/hosts");
    const asked = vi
      .spyOn(hosts.getLocalHost().containers, "givenEnv")
      .mockRejectedValue(Object.assign(new Error("This runner does not take the order"), { code: "UNKNOWN_ORDER" }));
    try {
      expect(await envOutdated(serverId)).toBe(false);
      // Not asked again at every look.
      expect(await envOutdated(serverId)).toBe(false);
      expect(asked).toHaveBeenCalledTimes(1);
    } finally {
      asked.mockRestore();
    }
  });

  it("leaves no value of a container's env in the panel's memory, only what the notice needs", async () => {
    const serverId = await runningWith(["EULA=TRUE", "CF_API_KEY=cf-key-only-in-the-container", "LD_PRELOAD=/data/x.so"]);

    expect(await envOutdated(serverId)).toBe(true);

    // Anything the panel keeps across requests (on globalThis), searched whole.
    const holds = (value: unknown, text: string, seen: Set<unknown>): boolean => {
      if (typeof value === "string") return value.includes(text);
      if (!value || typeof value !== "object" || seen.has(value)) return false;
      seen.add(value);
      const parts = value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : Object.values(value);
      return parts.some((part) => holds(part, text, seen));
    };
    const kept = (text: string) =>
      Object.getOwnPropertyNames(globalThis)
        .filter((name) => /aethera/i.test(name))
        .some((name) => holds((globalThis as Record<string, unknown>)[name], text, new Set()));
    expect(kept("cf-key-only-in-the-container")).toBe(false);
    expect(kept("/data/x.so")).toBe(false);
    // Asked again, it is still known.
    expect(await envOutdated(serverId)).toBe(true);
  });

  it("remembers at most 1000 containers, those it could not read too", async () => {
    const server = await createTestServer();
    const hosts = await import("@/lib/hosts");
    const { containerHoldsDroppedEnv } = await import("@/lib/docker/kept-container");
    const asked = vi
      .spyOn(hosts.getLocalHost().containers, "givenEnv")
      .mockRejectedValue(Object.assign(new Error("This runner does not take the order"), { code: "UNKNOWN_ORDER" }));
    try {
      for (let i = 0; i < 1100; i++) {
        expect(await containerHoldsDroppedEnv(server, `container-unread-${i}`)).toBe(false);
      }
      expect(asked).toHaveBeenCalledTimes(1100);
      expect(globalThis.aetheraGivenEnv!.size).toBeLessThanOrEqual(1000);
    } finally {
      asked.mockRestore();
    }
  });

  it("is not reported for a server without a container", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await ServerModel.updateOne({ _id: serverId }, { $set: { env: { LD_PRELOAD: "/data/x.so" } } });

    expect(await envOutdated(serverId)).toBe(false);
  });
});

describe("the containers stopped servers kept from before", () => {
  it("are removed unless the panel would make them so now, when a node's runner connects", async () => {
    const { removeOutdatedKeptContainers } = await import("@/lib/docker/kept-container");
    const { LOCAL_HOST_ID } = await import("@/lib/hosts");
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const server = await createTestServer({ name: `Kept ${n}`, identifier: `kept-${n}`, port: 25600 + n });
      const serverId = String(server._id);
      await serverService.startServer(serverId, ACTOR_ID);
      ids.push(serverId);
    }
    const containerOf = async (serverId: string) => (await serverService.getServer(serverId))!.containerId;
    const [current, holdsKey, madeBefore] = await Promise.all(ids.map(containerOf));
    // Stopped and kept as a panel did before it checked them: one holds a
    // key it now drops, one was made from other settings.
    for (const serverId of ids) {
      await ServerModel.updateOne({ _id: serverId }, { $set: { status: "stopped", containerStatus: "exited" } });
    }
    for (const id of [current, holdsKey, madeBefore]) containers.get(id!)!.running = false;
    containers.get(holdsKey!)!.env = ["LD_PRELOAD=/data/x.so"];
    containers.get(madeBefore!)!.config = "settings-v0";

    await removeOutdatedKeptContainers(LOCAL_HOST_ID);

    expect(containers.has(current!)).toBe(true);
    expect(await containerOf(ids[0])).toBe(current);
    expect(containers.has(holdsKey!)).toBe(false);
    expect(containers.has(madeBefore!)).toBe(false);
    expect(await containerOf(ids[1])).toBeFalsy();
    expect(await containerOf(ids[2])).toBeFalsy();
    for (const serverId of ids) expect((await serverService.getServer(serverId))!.status).toBe("stopped");
  });
});

// The pass runs when a node's runner connects. A user's start, or the node's
// own start after its boot, may work on the same server meanwhile: a held
// lifecycle op is a count, not a lock. Each interleaving is made by holding
// one call to Docker until the test lets it go.
describe("the pass over the kept containers, while a server is started", () => {
  type Container = ReturnType<typeof fakeDocker.getContainer>;
  let kept: typeof import("@/lib/docker/kept-container");
  let localHost: string;
  const undo: (() => void)[] = [];

  beforeEach(async () => {
    kept = await import("@/lib/docker/kept-container");
    localHost = (await import("@/lib/hosts")).LOCAL_HOST_ID;
    // The stamp follows the record it is taken from (here: its memory), so a
    // record read at another moment can judge the same container otherwise.
    const helpers = await import("@/lib/docker/helpers");
    const stamp = vi.mocked(helpers.deployConfigFromDoc);
    const before = stamp.getMockImplementation()!;
    stamp.mockImplementation((server, dataDir) => ({
      ...before(server, dataDir),
      labels: { "aethera.config": `memory-${server.memory}` },
    }));
    undo.push(() => stamp.mockImplementation(before));
  });

  afterEach(() => {
    while (undo.length) undo.pop()!();
  });

  /** Docker's containers as `change` makes them, for the rest of the test. */
  function wrapContainers(change: (id: string, container: Container) => Partial<Container>): void {
    const original = fakeDocker.getContainer;
    const spy = vi.spyOn(fakeDocker, "getContainer").mockImplementation((id: string) => {
      const container = original(id);
      return { ...container, ...change(id, container) };
    });
    undo.push(() => spy.mockRestore());
  }

  /**
   * Holds the next call `what` to Docker (of any container) until `release`,
   * which lets it go on, or fail with `failWith`. `reached` says which
   * container it was for, once it is held.
   */
  function holdNext(what: "inspect" | "stop" | "remove"): {
    reached: Promise<string>;
    release: (failWith?: Error) => void;
  } {
    let release!: (failWith?: Error) => void;
    const released = new Promise<Error | undefined>((resolve) => (release = resolve));
    let reach!: (id: string) => void;
    const reached = new Promise<string>((resolve) => (reach = resolve));
    let armed = true;
    wrapContainers((id, container) => ({
      [what]: async () => {
        if (armed) {
          armed = false;
          reach(id);
          const failure = await released;
          if (failure) throw failure;
        }
        return container[what]();
      },
    }));
    return { reached, release };
  }

  /** A server stopped with its container kept, made from 2048 MB. */
  async function keptServer(n: number): Promise<{ serverId: string; containerId: string }> {
    const server = await createTestServer({ name: `Kept ${n}`, identifier: `kept-${n}`, port: 25600 + n });
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    const containerId = (await serverService.getServer(serverId))!.containerId!;
    await ServerModel.updateOne({ _id: serverId }, { $set: { status: "stopped", containerStatus: "exited" } });
    Object.assign(containers.get(containerId)!, { running: false, config: "memory-2048" });
    return { serverId, containerId };
  }

  const setMemory = (serverId: string, memory: number) =>
    ServerModel.updateOne({ _id: serverId }, { $set: { memory } });

  it("leaves a server alone that its user started while the pass was busy with another", async () => {
    // Both changed while stopped: neither container is what the panel would make now.
    const servers = [await keptServer(1), await keptServer(2)];
    for (const { serverId } of servers) await setMemory(serverId, 4096);
    const first = holdNext("inspect");

    const passing = kept.removeOutdatedKeptContainers(localHost);
    const held = await first.reached;
    // The other one is changed back and started: its container is current
    // again, and the start runs it.
    const other = servers.find((s) => s.containerId !== held)!;
    await setMemory(other.serverId, 2048);
    await serverService.startServer(other.serverId, ACTOR_ID);
    expect(containers.get(other.containerId)?.running).toBe(true);
    first.release();
    await passing;

    // The pass judged it by the record it read before its loop: it took the
    // game down under its players.
    expect(mockRemove).not.toHaveBeenCalledWith(other.containerId);
    expect(containers.get(other.containerId)?.running).toBe(true);
    const started = await serverService.getServer(other.serverId);
    expect(started!.status).toBe("running");
    expect(started!.containerId).toBe(other.containerId);
  });

  it("judges each server by its record as it is when the pass gets to it", async () => {
    const servers = [await keptServer(1), await keptServer(2)];
    for (const { serverId } of servers) await setMemory(serverId, 4096);
    const first = holdNext("inspect");

    const passing = kept.removeOutdatedKeptContainers(localHost);
    const held = await first.reached;
    const other = servers.find((s) => s.containerId !== held)!;
    await setMemory(other.serverId, 2048);
    first.release();
    await passing;

    // Changed back: current, kept for a quick start.
    expect(containers.has(other.containerId)).toBe(true);
    expect((await serverService.getServer(other.serverId))!.containerId).toBe(other.containerId);
    // Still changed: removed.
    expect(containers.has(held)).toBe(false);
  });

  it("leaves the container to a start that claimed the server while the pass judged it", async () => {
    const { serverId, containerId } = await keptServer(1);
    await setMemory(serverId, 4096);
    // The pass's look at the container, after it read the record.
    const look = holdNext("inspect");

    const passing = kept.removeOutdatedKeptContainers(localHost);
    expect(await look.reached).toBe(containerId);
    // Changed back and started: the start reuses the container, current by
    // its record. The pass judged it by the record it read before.
    await setMemory(serverId, 2048);
    await serverService.startServer(serverId, ACTOR_ID);
    look.release();
    await passing;

    expect(mockRemove).not.toHaveBeenCalled();
    const started = await serverService.getServer(serverId);
    expect(started!.status).toBe("running");
    expect(started!.containerId).toBe(containerId);
    expect(containers.get(containerId)?.running).toBe(true);
  });

  it("leaves a container that the node's runner started after the pass looked at it, and stores the server running (#121)", async () => {
    const { serverId, containerId } = await keptServer(1);
    await setMemory(serverId, 4096);
    const removal = holdNext("remove");

    const passing = kept.removeOutdatedKeptContainers(localHost);
    expect(await removal.reached).toBe(containerId);
    // The runner starts it after its boot, between the pass's look and its removal.
    containers.get(containerId)!.running = true;
    removal.release();
    await passing;

    expect(containers.get(containerId)?.running).toBe(true);
    const after = await serverService.getServer(serverId);
    expect(after!.containerId).toBe(containerId);
    expect(after!.status).toBe("running");
  });

  it("counts a container as removed that somebody else removed in between", async () => {
    const { serverId, containerId } = await keptServer(1);
    await setMemory(serverId, 4096);
    const removal = holdNext("remove");
    const passing = kept.removeOutdatedKeptContainers(localHost);
    await removal.reached;
    containers.delete(containerId);
    removal.release(Object.assign(new Error(`No such container: ${containerId}`), { statusCode: 404 }));
    await passing;

    const after = await serverService.getServer(serverId);
    expect(after!.status).toBe("stopped");
    expect(after!.containerId).toBeFalsy();
  });

  it("removes it as before on a node whose runner does not know the way for a stopped one only", async () => {
    const { serverId, containerId } = await keptServer(1);
    await setMemory(serverId, 4096);
    const { hostFor } = await import("@/lib/hosts");
    const { HostError } = await import("@/host/errors");
    const host = hostFor((await serverService.getServer(serverId))!);
    const real = host.containers.remove.bind(host.containers);
    const asked: string[] = [];
    const remove = vi.spyOn(host.containers, "remove").mockImplementation(async (id, how) => {
      asked.push(how.mode);
      // The words of v1.3.0's runner.
      if (how.mode === "stopped") throw new HostError("REFUSED", "Not a way to remove a container");
      return real(id, how);
    });
    undo.push(() => remove.mockRestore());

    await kept.removeOutdatedKeptContainers(localHost);
    expect(asked).toEqual(["stopped", "replace"]);
    expect(containers.has(containerId)).toBe(false);
    expect((await serverService.getServer(serverId))!.containerId).toBeFalsy();
  });

  it("refuses a start while the pass removes the server's container, and starts it anew after", async () => {
    const { serverId, containerId } = await keptServer(1);
    await setMemory(serverId, 4096);
    // The removal, under way. (A stopped container gets no stop signal first.)
    const removal = holdNext("remove");

    const passing = kept.removeOutdatedKeptContainers(localHost);
    expect(await removal.reached).toBe(containerId);
    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toThrow(
      "Server cannot be started from state: stopping",
    );
    removal.release();
    await passing;

    const after = await serverService.getServer(serverId);
    expect(after!.status).toBe("stopped");
    expect(after!.containerId).toBeFalsy();
    expect(containers.has(containerId)).toBe(false);
    await serverService.startServer(serverId, ACTOR_ID);
    const started = await serverService.getServer(serverId);
    expect(started!.status).toBe("running");
    expect(started!.containerId).not.toBe(containerId);
    expect(containers.get(started!.containerId!)?.running).toBe(true);
  });

  it("leaves the container where the next pass finds it when the panel ends during its removal", async () => {
    const { serverId, containerId } = await keptServer(1);
    await setMemory(serverId, 4096);
    // The removal itself: a stop that fails before it does not keep it from going on.
    const removal = holdNext("remove");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    undo.push(() => warn.mockRestore());

    const passing = kept.removeOutdatedKeptContainers(localHost);
    await removal.reached;
    // What the database holds if the panel's process ends here (an update
    // of the panel, an out-of-memory kill): the record still points at the container.
    const left = await ServerModel.findById(serverId).lean();
    expect(left!.status).toBe("stopping");
    expect(left!.containerId).toBe(containerId);
    removal.release(new Error("the panel ended"));
    await passing;
    // The next process finds the record as it was left, and the container.
    await ServerModel.replaceOne({ _id: serverId }, left!);
    expect(containers.has(containerId)).toBe(true);

    // The node's runner connects to it: the node is compared, then the pass.
    const { syncHostServerStatuses } = await import("@/lib/docker/status-sync");
    await syncHostServerStatuses(localHost);
    expect((await serverService.getServer(serverId))!.containerId).toBe(containerId);
    await kept.removeOutdatedKeptContainers(localHost);

    expect(containers.has(containerId)).toBe(false);
    const after = await serverService.getServer(serverId);
    expect(after!.status).toBe("stopped");
    expect(after!.containerId).toBeFalsy();
  });

  it("keeps the node's boot start off a server while the pass removes its container", async () => {
    const { serverId, containerId } = await keptServer(1);
    await ServerModel.updateOne({ _id: serverId }, { $set: { startOnBoot: true } });
    await setMemory(serverId, 4096);
    mockDeploy.mockClear();
    const removal = holdNext("remove");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    undo.push(() => info.mockRestore());

    const passing = kept.removeOutdatedKeptContainers(localHost);
    await removal.reached;
    // The runner's report of the node's boot, which starts the servers still stopped.
    const { startServersAfterNodeBoot } = await import("@/lib/docker/boot-start");
    await startServersAfterNodeBoot(localHost);
    // A new container would take the old one's name, removing it by force
    // while it is stopped and saves.
    expect(mockDeploy).not.toHaveBeenCalled();
    removal.release();
    await passing;

    expect(containers.has(containerId)).toBe(false);
    expect((await serverService.getServer(serverId))!.status).toBe("stopped");
  });

  it("stores a container running that the node started after its boot, while the record still said stopped", async () => {
    const { serverId, containerId } = await keptServer(1);
    containers.get(containerId)!.env = ["LD_PRELOAD=/data/x.so"];
    // The runner's boot start, a moment before the pass.
    containers.get(containerId)!.running = true;

    await kept.removeOutdatedKeptContainers(localHost);

    expect(mockRemove).not.toHaveBeenCalled();
    expect(containers.get(containerId)?.running).toBe(true);
    // Its start event came while the pass held the server, and was let go:
    // the pass stores what it saw. The notice says what the container holds.
    const record = await serverService.getServer(serverId);
    expect(record!.status).toBe("running");
    expect(record!.containerId).toBe(containerId);
    expect((await serverService.getServerStatus(serverId)).envOutdated).toBe(true);
  });

  it("says the server is online when the pass stores it running, as its start event would have", async () => {
    const { sendServerEventToDiscordModule } = await import("@/lib/services/discord-module.service");
    const { serverId, containerId } = await keptServer(1);
    containers.get(containerId)!.env = ["LD_PRELOAD=/data/x.so"];
    // The runner's boot start, a moment before the pass.
    containers.get(containerId)!.running = true;
    vi.mocked(sendServerEventToDiscordModule).mockClear();

    await kept.removeOutdatedKeptContainers(localHost);

    expect((await serverService.getServer(serverId))!.status).toBe("running");
    expect(sendServerEventToDiscordModule).toHaveBeenCalledWith(
      serverId,
      "SERVER_STARTED",
      "Kept 1",
      "Server is now online.",
    );
  });

  it("says the server is online once when its start event and the pass both find it started", async () => {
    // The node's start event comes as the pass begins: its handler reads the
    // server stopped and looks at the container; the pass takes the server,
    // finds the container up, lets it go; the handler stores it running; the
    // pass's own sync then finds it running already. Only the write that
    // stored it running says so (#121).
    const { sendServerEventToDiscordModule } = await import("@/lib/services/discord-module.service");
    const { handleContainerEvent } = await import("@/lib/docker/event-listener");
    const { serverId, containerId } = await keptServer(1);
    containers.get(containerId)!.env = ["LD_PRELOAD=/data/x.so"];
    containers.get(containerId)!.running = true;
    vi.mocked(sendServerEventToDiscordModule).mockClear();

    let reachHandler!: () => void;
    const handlerLooks = new Promise<void>((resolve) => (reachHandler = resolve));
    let releaseHandler!: () => void;
    const handlerGoesOn = new Promise<void>((resolve) => (releaseHandler = resolve));
    const handler: { done?: Promise<void> } = {};
    let looks = 0;
    let taken = false;
    wrapContainers((id, container) => ({
      inspect: async () => {
        const seen = await container.inspect();
        if (id !== containerId) return seen;
        looks += 1;
        if (looks === 1) {
          // The handler's look, held until the pass has let the server go.
          reachHandler();
          await handlerGoesOn;
          return seen;
        }
        const status = (await ServerModel.findById(serverId).select("status").lean())?.status;
        if (status === "stopping") taken = true;
        else if (taken && status === "stopped") {
          // The pass's own sync: the handler's write comes first.
          taken = false;
          releaseHandler();
          await handler.done;
        }
        return seen;
      },
    }));

    handler.done = handleContainerEvent({
      action: "start",
      actor: { id: containerId, attributes: { "aethera.type": "minecraft" } },
      timestamp: new Date(),
    } as Parameters<typeof handleContainerEvent>[0]);
    await handlerLooks;
    await kept.removeOutdatedKeptContainers(localHost);
    await handler.done;

    expect((await serverService.getServer(serverId))!.status).toBe("running");
    const online = vi
      .mocked(sendServerEventToDiscordModule)
      .mock.calls.filter(([id, type]) => id === serverId && type === "SERVER_STARTED");
    expect(online).toHaveLength(1);
  });

  it("says nothing when the pass finds the server stopped, as it was", async () => {
    const { sendServerEventToDiscordModule } = await import("@/lib/services/discord-module.service");
    await keptServer(1);
    vi.mocked(sendServerEventToDiscordModule).mockClear();

    await kept.removeOutdatedKeptContainers(localHost);

    expect(sendServerEventToDiscordModule).not.toHaveBeenCalled();
  });

  it("leaves it running also when the node starts it just after the pass first looked", async () => {
    const { serverId, containerId } = await keptServer(1);
    containers.get(containerId)!.env = ["LD_PRELOAD=/data/x.so"];
    let looked = false;
    wrapContainers((id, container) => ({
      inspect: async () => {
        const seen = await container.inspect();
        if (!looked && id === containerId) {
          looked = true;
          containers.get(id)!.running = true;
        }
        return seen;
      },
    }));

    await kept.removeOutdatedKeptContainers(localHost);

    expect(looked).toBe(true);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(containers.get(containerId)?.running).toBe(true);
    expect((await serverService.getServer(serverId))!.status).toBe("running");
  });

  it("leaves it running also when the node starts it right after the pass took the server", async () => {
    const { serverId, containerId } = await keptServer(1);
    containers.get(containerId)!.env = ["LD_PRELOAD=/data/x.so"];
    // The runner's boot start, right after the pass's first write.
    const write = ServerModel.updateOne.bind(ServerModel);
    let taken = false;
    const spy = vi.spyOn(ServerModel, "updateOne").mockImplementation(((
      ...args: Parameters<typeof ServerModel.updateOne>
    ) =>
      write(...args).then((result) => {
        if (!taken) {
          taken = true;
          containers.get(containerId)!.running = true;
        }
        return result;
      })) as never);
    undo.push(() => spy.mockRestore());

    await kept.removeOutdatedKeptContainers(localHost);

    expect(taken).toBe(true);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(containers.get(containerId)?.running).toBe(true);
    const record = await serverService.getServer(serverId);
    expect(record!.status).toBe("running");
    expect(record!.containerId).toBe(containerId);
  });

  it("gives the container back to the record when it cannot be removed, so the next pass tries again", async () => {
    const { serverId, containerId } = await keptServer(1);
    await setMemory(serverId, 4096);
    wrapContainers(() => ({
      remove: async () => {
        throw new Error("docker did not answer");
      },
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    undo.push(() => warn.mockRestore());

    await kept.removeOutdatedKeptContainers(localHost);

    const after = await serverService.getServer(serverId);
    expect(after!.status).toBe("stopped");
    expect(after!.containerId).toBe(containerId);
    expect(after!.containerStatus).toBe("exited");
    expect(containers.has(containerId)).toBe(true);
  });
});

// server.properties belongs to the game while it runs. What is saved in the
// meantime waits on the server record and is written while the server is down.
describe("server.properties and the start of a server", () => {
  const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
    mock.mock.invocationCallOrder.at(-1)!;

  it("is brought up to date before a new container is deployed", async () => {
    const server = await createTestServer();

    await serverService.startServer(String(server._id), ACTOR_ID);

    expect(mockApplyProperties).toHaveBeenCalledTimes(1);
    expect(order(mockApplyProperties)).toBeLessThan(order(mockDeploy));
  });

  it("is brought up to date between the stop and the start of a restart", async () => {
    const server = await createTestServer();
    const serverId = String(server._id);
    await serverService.startServer(serverId, ACTOR_ID);
    mockApplyProperties.mockClear();

    await serverService.beginRestartServer(serverId, ACTOR_ID);
    await waitForStatus(serverId, "running");

    expect(mockApplyProperties).toHaveBeenCalledTimes(1);
    expect(order(mockStopSignal)).toBeLessThan(order(mockApplyProperties));
    expect(order(mockApplyProperties)).toBeLessThan(order(mockStartContainer));
  });

  it("keeps a restart pending while a saved property has not reached the file", () => {
    const waiting = [{ key: "max-players", value: "50" }];

    expect(
      serverService.isRestartPending({
        status: "running",
        configRevision: 3,
        runningRevision: 3,
        pendingProperties: waiting,
      }),
    ).toBe(true);
    expect(
      serverService.isRestartPending({
        status: "stopped",
        configRevision: 3,
        runningRevision: 3,
        pendingProperties: waiting,
      }),
    ).toBe(false);
  });

  it("refuses a game port equal to the RCON port and an RCON port equal to the game port (N2)", async () => {
    const server = await createTestServer();
    type Patch = Parameters<typeof serverService.updateServer>[1];
    await ServerModel.updateOne({ _id: server._id }, { $set: { port: 25571, rconPort: 25575 } });

    await expect(serverService.updateServer(String(server._id), { port: 25575 } as Patch)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/RCON port must differ/),
    });
    await expect(serverService.updateServer(String(server._id), { rconPort: 25571 } as Patch)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/RCON port must differ/),
    });
  });

  it("is no setting of the container: the file is changed, not the server record", async () => {
    const server = await createTestServer();
    type Patch = Parameters<typeof serverService.updateServer>[1];

    await expect(
      serverService.updateServer(String(server._id), {
        properties: { motd: "x" },
      } as unknown as Patch),
    ).rejects.toThrow("cannot be changed: properties");
  });
});

describe("isPortAvailable", () => {
  it("returns true for an available port", async () => {
    const result = await serverService.isPortAvailable(25565);
    expect(result).toBe(true);
  });
});

describe("getRamRemaining", () => {
  it("returns memory info", async () => {
    const ram = await serverService.getRamRemaining();
    expect(ram).toHaveProperty("total");
    expect(ram).toHaveProperty("used");
    expect(ram).toHaveProperty("available");
    expect(ram.total).toBeGreaterThan(0);
  });
});

describe("createServer with version 'latest'", () => {
  it("resolves to a concrete version and defaults to the highest java", async () => {
    const server = await createTestServer({ version: "latest", identifier: "latest-mc" });

    expect(server.version).toBe("latest");
    expect(server.resolvedMinecraftVersion).toBe("1.21.4");
    // "latest" servers default to the highest supported Java (future-proof).
    expect(server.javaVersion).toBe("25");
  });

  it("leaves a pinned version untouched", async () => {
    const server = await createTestServer({ version: "1.20.1", identifier: "pinned-mc" });

    expect(server.version).toBe("1.20.1");
    expect(server.resolvedMinecraftVersion).toBeUndefined();
  });
});

describe("starting a server reached by name", () => {
  type Spec = { routing?: { proxy: string }; proxyOff?: string };
  const specs: Spec[] = [];

  beforeEach(async () => {
    specs.length = 0;
    // A routed deploy needs a router on the host; what the panel hands the
    // host is what is looked at here.
    const hosts = await import("@/lib/hosts");
    vi.spyOn(hosts.getLocalHost().containers, "deploy").mockImplementation(async (_ref, spec) => {
      specs.push(spec as Spec);
      containers.set("routed-1", { running: true, config: settings });
      return { containerId: "routed-1", status: "running" };
    });
    // The real config for these: routing and proxyOff come from the record.
    const helpers = await import("@/lib/docker/helpers");
    const real = await vi.importActual<typeof import("@/lib/docker/helpers")>("@/lib/docker/helpers");
    vi.mocked(helpers.deployConfigFromDoc).mockImplementation((server, dir) => {
      const config = real.deployConfigFromDoc(server, dir);
      return { ...config, labels: { ...config.labels, "aethera.config": settings } };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function routedPaper() {
    const server = await createTestServer({ serverType: "paper", version: "1.21.1" });
    await ServerModel.updateOne({ _id: server._id }, { $set: { route: { name: "play" } } });
    return String(server._id);
  }

  it("deploys it with its PROXY kind and keeps the kind it set up", async () => {
    const serverId = await routedPaper();

    await serverService.startServer(serverId, ACTOR_ID);

    expect(specs).toHaveLength(1);
    expect(specs[0].routing).toEqual({ proxy: "paper" });
    expect(specs[0].proxyOff).toBeUndefined();
    const stored = await ServerModel.findById(serverId).lean();
    expect(stored?.proxySetUp).toBe("paper");
    expect(stored?.route?.proxy).toBe("paper");
  });

  it("turns the kind off with the next deploy after a switch back to its own port", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    await serverService.stopServer(serverId, ACTOR_ID);
    await ServerModel.updateOne({ _id: serverId }, { $unset: { route: 1, routeKey: 1 } });
    specs.length = 0;

    await serverService.startServer(serverId, ACTOR_ID);

    expect(specs).toHaveLength(1);
    expect(specs[0].proxyOff).toBe("paper");
    expect(specs[0].routing).toBeUndefined();
    expect((await ServerModel.findById(serverId).lean())?.proxySetUp).toBeUndefined();
  });

  it("writes the kind down before the deploy: after a failed first start and a switch back, the next deploy turns it off", async () => {
    const serverId = await routedPaper();
    const hosts = await import("@/lib/hosts");
    vi.mocked(hosts.getLocalHost().containers.deploy).mockImplementationOnce(async (_ref, spec) => {
      // The host wrote Paper's switch, then the container could not be made.
      specs.push(spec as Spec);
      throw new Error("pull access denied");
    });

    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toThrow("pull access denied");
    const failed = await ServerModel.findById(serverId).lean();
    expect(failed?.status).toBe("error");
    expect(failed?.proxySetUp).toBe("paper");

    // Switched back to its own port, as setServerRouting does.
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { port: 25570 }, $unset: { route: 1, routeKey: 1 }, $inc: { configRevision: 1 } },
    );
    specs.length = 0;
    await serverService.startServer(serverId, ACTOR_ID);

    expect(specs).toHaveLength(1);
    expect(specs[0].routing).toBeUndefined();
    expect(specs[0].proxyOff).toBe("paper");
    expect((await ServerModel.findById(serverId).lean())?.proxySetUp).toBeUndefined();
  });

  it("keeps the kind written down when a stop cancels the first start", async () => {
    const serverId = await routedPaper();
    const hosts = await import("@/lib/hosts");
    vi.mocked(hosts.getLocalHost().containers.deploy).mockImplementationOnce(async (_ref, spec) => {
      specs.push(spec as Spec);
      containers.set("routed-1", { running: true, config: settings });
      // A stop was asked for while the container came up.
      await ServerModel.updateOne({ _id: serverId }, { $set: { status: "stopping" } });
      return { containerId: "routed-1", status: "running" };
    });

    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toThrow("cancelled");
    expect((await ServerModel.findById(serverId).lean())?.proxySetUp).toBe("paper");
  });

  it("turns off the kind it set up once its version takes none, and keeps none", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    await serverService.stopServer(serverId, ACTOR_ID);
    // Paper before 1.19 takes no PROXY header.
    await ServerModel.updateOne({ _id: serverId }, { $set: { version: "1.18.2" } });
    specs.length = 0;

    await serverService.startServer(serverId, ACTOR_ID);

    expect(specs[0].routing).toEqual({ proxy: "none" });
    expect(specs[0].proxyOff).toBe("paper");
    expect((await ServerModel.findById(serverId).lean())?.proxySetUp).toBeUndefined();
  });

  /** The server's loader becomes Fabric, whose PROXY mod for its version the panel knows already. */
  async function toFabric(serverId: string) {
    await ServerModel.updateOne(
      { _id: serverId },
      {
        $set: {
          serverType: "fabric",
          "route.modFor": "fabric@1.21.1",
          "route.modVersion": "abcdefgh",
          "route.modFile": "proxy-protocol.jar",
        },
        $inc: { configRevision: 1 },
      },
    );
  }

  it("keeps the kind set up before a loader change known when the deploy fails before turning it off (#93)", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    await serverService.stopServer(serverId, ACTOR_ID);
    await toFabric(serverId);
    const hosts = await import("@/lib/hosts");
    vi.mocked(hosts.getLocalHost().containers.deploy).mockImplementationOnce(async (_ref, spec) => {
      // The deploy failed before the host turned Paper's switch off.
      specs.push(spec as Spec);
      throw new Error("the project's network could not be made");
    });
    specs.length = 0;

    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toThrow("network could not be made");
    expect(specs[0]).toMatchObject({ routing: { proxy: "fabric" }, proxyOff: "paper" });
    const failed = (await ServerModel.findById(serverId).lean())!;
    // Both may be on now: Fabric's (written before the deploy) and Paper's (never turned off).
    expect(failed.proxySetUp).toBe("fabric");
    expect(failed.proxyStillOn).toEqual(["paper"]);

    // Back to Paper on a port of its own: Paper's switch is the one a forged header would pass, and goes first.
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { serverType: "paper", port: 25570 }, $unset: { route: 1, routeKey: 1 }, $inc: { configRevision: 1 } },
    );
    specs.length = 0;
    await serverService.startServer(serverId, ACTOR_ID);
    expect(specs).toHaveLength(1);
    expect(specs[0].routing).toBeUndefined();
    expect(specs[0].proxyOff).toBe("paper");
    const after = (await ServerModel.findById(serverId).lean())!;
    expect(after.proxySetUp).toBeUndefined();
    expect(after.proxyStillOn).toEqual(["fabric"]);

    // Fabric's with the next deploy; then none is left.
    await serverService.stopServer(serverId, ACTOR_ID);
    specs.length = 0;
    await serverService.startServer(serverId, ACTOR_ID);
    expect(specs[0].proxyOff).toBe("fabric");
    const clean = (await ServerModel.findById(serverId).lean())!;
    expect(clean.proxySetUp).toBeUndefined();
    expect(clean.proxyStillOn).toBeUndefined();
  });

  it("turns off first the kind a Paper fork reads, Paper's, after a loader change whose deploy failed (#93)", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    await serverService.stopServer(serverId, ACTOR_ID);
    await toFabric(serverId);
    const hosts = await import("@/lib/hosts");
    vi.mocked(hosts.getLocalHost().containers.deploy).mockImplementationOnce(async (_ref, spec) => {
      specs.push(spec as Spec);
      throw new Error("the project's network could not be made");
    });
    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toThrow("network could not be made");
    expect((await ServerModel.findById(serverId).lean())?.proxyStillOn).toEqual(["paper"]);

    // Purpur on a port of its own: it reads Paper's config, whose switch a forged header would pass.
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { serverType: "purpur", port: 25571 }, $unset: { route: 1, routeKey: 1 }, $inc: { configRevision: 1 } },
    );
    specs.length = 0;
    await serverService.startServer(serverId, ACTOR_ID);
    expect(specs).toHaveLength(1);
    expect(specs[0].proxyOff).toBe("paper");
    expect((await ServerModel.findById(serverId).lean())?.proxyStillOn).toEqual(["fabric"]);
  });

  it("turns off first the kind Quilt reads, Fabric's, and refuses a start whose software it cannot tell while several are owed (#93)", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    await serverService.stopServer(serverId, ACTOR_ID);
    // Paper's switch and Fabric's may both be on; it runs on a port of its own now.
    await ServerModel.updateOne(
      { _id: serverId },
      {
        $set: { serverType: "quilt", port: 25572, proxySetUp: "paper", proxyStillOn: ["fabric"] },
        $unset: { route: 1, routeKey: 1 },
        $inc: { configRevision: 1 },
      },
    );
    specs.length = 0;
    await serverService.startServer(serverId, ACTOR_ID);
    expect(specs[0].proxyOff).toBe("fabric");
    await serverService.stopServer(serverId, ACTOR_ID);

    // A pack whose loader the panel does not know, with two kinds owed: not started.
    await ServerModel.updateOne(
      { _id: serverId },
      {
        $set: { serverType: "modrinth", resolvedLoader: "something-else", proxySetUp: "paper", proxyStillOn: ["fabric"] },
        $inc: { configRevision: 1 },
      },
    );
    specs.length = 0;
    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toMatchObject({
      statusCode: 409,
      code: "PROXY_KIND_UNKNOWN",
    });
    expect(specs).toHaveLength(0);
    const kept = (await ServerModel.findById(serverId).lean())!;
    expect(kept.proxySetUp).toBe("paper");
    expect(kept.proxyStillOn).toEqual(["fabric"]);
    // Said before the 202 and before anything is stopped or backed up (N3).
    const { assertStartAllowed } = await import("@/lib/servers/hardening");
    await expect(assertStartAllowed(serverId)).rejects.toMatchObject({ statusCode: 409, code: "PROXY_KIND_UNKNOWN" });
    await expect(serverService.beginStartServer(serverId, ACTOR_ID)).rejects.toMatchObject({
      statusCode: 409,
      code: "PROXY_KIND_UNKNOWN",
    });
  });

  it("turns off a kind still owed before it starts a kept container: it deploys anew (#93)", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    // Stopped with its container kept; Fabric's switch is still owed from a deploy that failed once.
    await ServerModel.updateOne({ _id: serverId }, { $set: { status: "stopped", proxyStillOn: ["fabric"] } });
    containers.get("routed-1")!.running = false;
    specs.length = 0;

    await serverService.startServer(serverId, ACTOR_ID);

    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ routing: { proxy: "paper" }, proxyOff: "fabric" });
    const after = (await ServerModel.findById(serverId).lean())!;
    expect(after.proxySetUp).toBe("paper");
    expect(after.proxyStillOn).toBeUndefined();
  });

  it("refuses to start it on a host whose runner is too old to route", async () => {
    const serverId = await routedPaper();
    const sync = await import("@/lib/routing/routes-sync");
    vi.spyOn(sync, "hostRouting").mockResolvedValue("needs-update");

    await expect(serverService.startServer(serverId, ACTOR_ID)).rejects.toMatchObject({
      statusCode: 409,
      code: "ROUTING_NEEDS_UPDATE",
    });
    expect(specs).toHaveLength(0);
  });

  it("says a running routed server is not reachable while its router does not run", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    const sync = await import("@/lib/routing/routes-sync");
    const state = { router: "stopped", current: true, startedAt: null, detail: null };
    vi.spyOn(sync, "lastRoutingState").mockReturnValue({ state, at: Date.now() } as never);

    expect((await serverService.getServerStatus(serverId)).reachable).toBe(false);

    vi.spyOn(sync, "lastRoutingState").mockReturnValue({ state: { ...state, router: "running" }, at: 0 } as never);
    expect((await serverService.getServerStatus(serverId)).reachable).toBeUndefined();
  });

  it("tells a page what its routed server's start did with the players' addresses, so the line is never stale", async () => {
    const serverId = await routedPaper();
    await serverService.startServer(serverId, ACTOR_ID);
    const stored = (await ServerModel.findById(serverId).lean())?.route;

    const status = await serverService.getServerStatus(serverId);
    expect(stored?.proxy).toBeTruthy();
    expect(status.routeProxy).toEqual({ proxy: stored?.proxy, why: stored?.why });

    // A later start that cannot pass them on changes what the page is told.
    await ServerModel.updateOne({ _id: serverId }, { $set: { "route.proxy": "none", "route.why": "loader" } });
    expect((await serverService.getServerStatus(serverId)).routeProxy).toEqual({ proxy: "none", why: "loader" });
  });

  it("tells a server without a route nothing about the players' addresses", async () => {
    const serverId = await routedPaper();
    await ServerModel.updateOne({ _id: serverId }, { $unset: { route: 1 } });
    expect((await serverService.getServerStatus(serverId)).routeProxy).toBeUndefined();
  });
});
