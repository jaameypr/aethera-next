import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { AUTOPAUSE_HARDENED_TEXT, HARDENED_LABEL } from "@/host/rules/hardening";

// A server whose env turns the image's autopause on, on a host that hardens
// its servers' containers: it is not started with both (its knockd cannot
// start there, and it would never pause), and it is never started without
// the hardening either. Its start is refused, saying the fix; its page says
// why. A container kept from before the host hardened is not started as it
// is: the next start makes it anew, hardened.

const mockDeploy = vi.fn();
const mockOrchestrator = {
  deploy: mockDeploy,
  destroy: vi.fn(),
  health: vi.fn(),
  presets: { register: vi.fn() },
  attach: { console: vi.fn(), send: vi.fn() },
};

interface FakeContainer {
  running: boolean;
  labels: Record<string, string>;
  /** Docker's HostConfig of it: what the host's inspect tells hardening by. */
  hostConfig?: Record<string, unknown>;
  env?: string[];
}
const containers = new Map<string, FakeContainer>();
const IMAGE_ENV = ["PATH=/usr/local/bin:/usr/bin", "UID=1000", "GID=1000", "TYPE=VANILLA"];
const mockRemove = vi.fn();
/** Each look Docker is asked for at a container, by its id. */
const inspected = vi.fn();

function notFound(): Error {
  return Object.assign(new Error("no such container"), { statusCode: 404 });
}

const fakeDocker = {
  getContainer: (id: string) => ({
    inspect: async () => {
      inspected(id);
      const c = containers.get(id);
      if (!c) throw notFound();
      return {
        State: {
          Running: c.running,
          ExitCode: 0,
          OOMKilled: false,
          Status: c.running ? "running" : "exited",
          StartedAt: new Date(Date.now() - 5_000).toISOString(),
        },
        Image: "sha256:image",
        Config: { Labels: c.labels, Env: [...IMAGE_ENV, ...(c.env ?? [])] },
        HostConfig: c.hostConfig ?? {},
      };
    },
    stop: async () => {
      const c = containers.get(id);
      if (!c) throw notFound();
      c.running = false;
    },
    remove: async () => {
      mockRemove(id);
      if (!containers.delete(id)) throw notFound();
    },
  }),
  getImage: (_ref: string) => ({ inspect: async () => ({ Config: { Env: IMAGE_ENV } }) }),
  listContainers: async () => [],
  ping: async () => "OK",
};

/** What the host hands the orchestrator, as far as these tests look. */
interface DeployedConfig {
  labels?: Record<string, string>;
  security?: { capDrop?: string[]; capAdd?: string[]; noNewPrivileges?: boolean };
  resources?: { pids?: { limit: number } };
}

/** The HostConfig Docker gives a container made from `config`, as the orchestrator builds it. */
function hostConfigOf(config: DeployedConfig): Record<string, unknown> {
  return {
    ...(config.security?.capDrop ? { CapDrop: config.security.capDrop } : {}),
    ...(config.security?.capAdd ? { CapAdd: config.security.capAdd } : {}),
    ...(config.security?.noNewPrivileges ? { SecurityOpt: ["no-new-privileges"] } : {}),
    ...(config.resources?.pids ? { PidsLimit: config.resources.pids.limit } : {}),
  };
}

/** The HostConfig of a container a hardening host made. */
const HARDENED_HOST = {
  CapDrop: ["ALL"],
  CapAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"],
  SecurityOpt: ["no-new-privileges"],
  PidsLimit: 4096,
};

const mockStartContainer = vi.fn(async (_docker: unknown, id: string) => {
  const c = containers.get(id);
  if (!c) throw Object.assign(new Error("not found"), { code: "CONTAINER_NOT_FOUND" });
  c.running = true;
});

vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => mockOrchestrator),
  getDockerClient: vi.fn(async () => fakeDocker),
  CONTAINER_PREFIX_MC: "aethera-mc-",
  CONTAINER_PREFIX_HYT: "aethera-hyt-",
}));

vi.mock("@pruefertit/docker-orchestrator", () => ({
  startContainer: (docker: unknown, id: string) => mockStartContainer(docker, id),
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

vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/services/server-properties.service", () => ({
  applyPropertiesBeforeStart: vi.fn(async () => {}),
}));

vi.mock("@/lib/services/minecraft-version.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/minecraft-version.service")>();
  return { ...actual, getLatestRelease: vi.fn().mockResolvedValue("1.21.4") };
});

let serverService: typeof import("@/lib/services/server.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let stampOf: (server: import("@/lib/db/models/server").IServer) => string;

let mongo: MongoMemoryServer;
const ACTOR_ID = new mongoose.Types.ObjectId().toString();
const PROJECT_KEY = "pause-project";
let counter = 0;
let savedSetting: string | undefined;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  serverService = await import("@/lib/services/server.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  const { deployConfigFromDoc } = await import("@/lib/docker/helpers");
  const { fingerprintDataDir } = await import("@/lib/hosts");
  stampOf = (server) => deployConfigFromDoc(server, fingerprintDataDir(server)).labels!["aethera.config"];

  await (await import("@/lib/db/connection")).connectDB();
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.create({ name: "Pause", key: PROJECT_KEY, owner: ACTOR_ID, members: [] });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let deployed = 0;
beforeEach(async () => {
  savedSetting = process.env.AETHERA_SERVER_HARDENING;
  delete process.env.AETHERA_SERVER_HARDENING;
  await ServerModel.deleteMany({});
  await NodeModel.deleteMany({});
  containers.clear();
  deployed = 0;
  mockDeploy.mockReset();
  mockDeploy.mockImplementation(async (config: DeployedConfig) => {
    deployed += 1;
    const containerId = `container-${deployed}`;
    containers.set(containerId, { running: true, labels: { ...(config.labels ?? {}) }, hostConfig: hostConfigOf(config) });
    return { containerId, status: "running" };
  });
  mockRemove.mockClear();
  mockStartContainer.mockClear();
  (await import("@/lib/docker/kept-container")).forgetGivenEnv();
});

afterEach(() => {
  if (savedSetting === undefined) delete process.env.AETHERA_SERVER_HARDENING;
  else process.env.AETHERA_SERVER_HARDENING = savedSetting;
});

/** A stopped server of this machine, as stored: its env written while the host did not harden. */
async function storedServer(env: Record<string, string>, extra: Record<string, unknown> = {}) {
  const made = await ServerModel.create({
    name: "Paused",
    identifier: `paused-${++counter}`,
    projectKey: PROJECT_KEY,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25000 + counter,
    memory: 1024,
    status: "stopped",
    env,
    properties: {},
    access: [],
    ...extra,
  });
  return made.toObject() as import("@/lib/db/models/server").IServer;
}

const stored = async (id: string) => (await ServerModel.findById(id).lean())!;

describe("a server with autopause, on the panel's machine while it hardens", () => {
  beforeEach(() => {
    process.env.AETHERA_SERVER_HARDENING = "true";
  });

  it.each(["start", "beginStart"] as const)("is refused at a %s, saying the fix, and nothing is made", async (how) => {
    const server = await storedServer({ ENABLE_AUTOPAUSE: "TRUE" });
    const id = String(server._id);
    const start = how === "start" ? serverService.startServer(id, ACTOR_ID) : serverService.beginStartServer(id, ACTOR_ID);
    await expect(start).rejects.toMatchObject({
      statusCode: 409,
      code: "AUTOPAUSE_HARDENED",
      message: AUTOPAUSE_HARDENED_TEXT,
      keys: ["ENABLE_AUTOPAUSE"],
    });
    expect(AUTOPAUSE_HARDENED_TEXT).toMatch(/remove ENABLE_AUTOPAUSE/);
    expect((await stored(id)).status).toBe("stopped");
    expect(mockDeploy).not.toHaveBeenCalled();
  });

  it("is refused at a restart and a rebuild while it runs: it keeps running as it is", async () => {
    const server = await storedServer({ ENABLE_AUTOPAUSE: "on" }, { status: "running", containerId: "old-1" });
    containers.set("old-1", { running: true, labels: { "aethera.config": stampOf(server) }, env: ["ENABLE_AUTOPAUSE=on"] });
    const id = String(server._id);

    for (const restart of [serverService.beginRestartServer, serverService.beginRecreateServer, serverService.recreateServer]) {
      await expect(restart(id, ACTOR_ID)).rejects.toMatchObject({ statusCode: 409, code: "AUTOPAUSE_HARDENED" });
      expect((await stored(id)).status).toBe("running");
      expect(containers.get("old-1")?.running).toBe(true);
    }
    expect(mockDeploy).not.toHaveBeenCalled();
  });

  it("is not started with the host's start of its servers either: it stays stopped, and its page says why", async () => {
    const server = await storedServer({ ENABLE_AUTOPAUSE: "yes" }, { startOnBoot: true });
    const id = String(server._id);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The machine has just booted: its servers set to start with it are started.
      await (await import("@/lib/docker/boot-start")).startServersAfterHostBoot(0);
      expect(warned.mock.calls.flat().join(" ")).toContain(AUTOPAUSE_HARDENED_TEXT);
    } finally {
      warned.mockRestore();
    }
    expect(mockDeploy).not.toHaveBeenCalled();
    expect((await stored(id)).status).toBe("stopped");
    expect((await serverService.getServerStatus(id)).autopauseRefused).toBe(true);
  });

  it("costs its page no second read of the server's record", async () => {
    const server = await storedServer({ ENABLE_AUTOPAUSE: "yes" });
    const id = String(server._id);
    const reads = vi.spyOn(ServerModel, "findById");
    try {
      await serverService.getServerStatus(id);
      const hardened = reads.mock.calls.length;
      reads.mockClear();
      delete process.env.AETHERA_SERVER_HARDENING;
      await serverService.getServerStatus(id);
      expect(hardened).toBe(reads.mock.calls.length);
    } finally {
      reads.mockRestore();
    }
  });

  it("is made hardened at the start after ENABLE_AUTOPAUSE was removed", async () => {
    const server = await storedServer({ ENABLE_AUTOPAUSE: "TRUE" });
    const id = String(server._id);
    await serverService.updateServer(id, { env: { MOTD: "Hi" } } as never);
    expect((await serverService.getServerStatus(id)).autopauseRefused).toBe(false);

    await serverService.startServer(id, ACTOR_ID);
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    const config = mockDeploy.mock.calls[0][0] as { security?: unknown; labels: Record<string, string> };
    expect(config.security).toEqual({ capDrop: ["ALL"], capAdd: expect.any(Array), noNewPrivileges: true });
    expect(config.labels[HARDENED_LABEL]).toBe("true");
    expect((await stored(id)).status).toBe("running");
  });
});

describe("a server with autopause where the host does not harden", () => {
  it.each([undefined, "false", "off"])("starts as before with the setting %j: autopause works there", async (value) => {
    if (value !== undefined) process.env.AETHERA_SERVER_HARDENING = value;
    const server = await storedServer({ ENABLE_AUTOPAUSE: "TRUE" });
    const id = String(server._id);
    await serverService.startServer(id, ACTOR_ID);
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect(mockDeploy.mock.calls[0][0]).not.toHaveProperty("security");
    expect((await serverService.getServerStatus(id)).autopauseRefused).toBe(false);
  });
});

describe("a server on a node", () => {
  async function node(serverHardening?: boolean) {
    const made = await NodeModel.create({
      name: `n${++counter}`,
      state: "active",
      createdBy: new mongoose.Types.ObjectId(),
      ...(serverHardening === undefined ? {} : { serverHardening }),
    });
    return made._id.toString();
  }

  it("is refused at its start when its node says it hardens, before the node is asked", async () => {
    const server = await storedServer({ ENABLE_AUTOPAUSE: "1" }, { host: await node(true) });
    const id = String(server._id);
    await expect(serverService.beginStartServer(id, ACTOR_ID)).rejects.toMatchObject({ statusCode: 409, code: "AUTOPAUSE_HARDENED" });
    expect((await stored(id)).status).toBe("stopped");
    expect((await serverService.getServerStatus(id)).autopauseRefused).toBe(true);
  });

  it.each([false, undefined])("is not refused by the panel when its node says %s (the node itself still refuses)", async (hardens) => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const server = await storedServer({ ENABLE_AUTOPAUSE: "1" }, { host: await node(hardens) });
    expect((await serverService.getServerStatus(String(server._id))).autopauseRefused).toBe(false);
  });
});

describe("a container made before its host hardened, as the server's page sees it", () => {
  /** A running server whose container was made with these labels and host settings. */
  async function running(labels: Record<string, string>, hostConfig?: Record<string, unknown>) {
    const server = await storedServer({ MOTD: "Hi" }, { status: "running", containerId: "run-1", containerStatus: "running" });
    containers.set("run-1", { running: true, labels: { "aethera.config": stampOf(server), ...labels }, hostConfig });
    return String(server._id);
  }

  it("is pointed out while the host hardens and the container is not labeled hardened", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await running({});
    const status = await serverService.getServerStatus(id);
    expect(status.status).toBe("running");
    expect(status.hardeningPending).toBe(true);
  });

  it("is not pointed out when the container was made hardened", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await running({ [HARDENED_LABEL]: "true" }, HARDENED_HOST);
    expect((await serverService.getServerStatus(id)).hardeningPending).toBe(false);
  });

  // An image can carry the label too: Docker merges its labels into the container's (#118 review I1).
  it("is pointed out when the label comes from the image of a container made without hardening", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await running({ [HARDENED_LABEL]: "true" });
    expect((await serverService.getServerStatus(id)).hardeningPending).toBe(true);
  });

  it("is pointed out for a container made hardened before it had a pids limit", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { PidsLimit: _none, ...withoutLimit } = HARDENED_HOST;
    const id = await running({ [HARDENED_LABEL]: "true" }, withoutLimit);
    expect((await serverService.getServerStatus(id)).hardeningPending).toBe(true);
  });

  it("is not pointed out while the host does not harden", async () => {
    const id = await running({});
    expect((await serverService.getServerStatus(id)).hardeningPending).toBe(false);
  });

  it("is not pointed out for a server without a container", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const server = await storedServer({ MOTD: "Hi" });
    expect((await serverService.getServerStatus(String(server._id))).hardeningPending).toBe(false);
  });

  it.each([
    [{}, undefined, true],
    [{ [HARDENED_LABEL]: "true" }, HARDENED_HOST, false],
  ])("is told from the one look a poll takes at the container (labels %j)", async (labels, hostConfig, pending) => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await running(labels, hostConfig);
    // The first poll reads the container's env too, which is kept from then on.
    await serverService.getServerStatus(id);
    inspected.mockClear();

    expect((await serverService.getServerStatus(id)).hardeningPending).toBe(pending);
    expect(inspected).toHaveBeenCalledTimes(1);
  });

  it("is not pointed out for a stopped server's kept container: the panel's next start makes it anew", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const server = await storedServer({ MOTD: "Hi" }, { containerId: "kept-9", containerStatus: "exited" });
    containers.set("kept-9", { running: false, labels: { "aethera.config": stampOf(server) } });
    const status = await serverService.getServerStatus(String(server._id));
    expect(status.status).toBe("stopped");
    expect(status.hardeningPending).toBe(false);
  });
});

describe("a stopped server's kept container", () => {
  /** A stopped server whose container was kept by a soft stop, made from its settings now. */
  async function kept(labels: Record<string, string> = {}, hostConfig?: Record<string, unknown>) {
    const server = await storedServer({ MOTD: "Hi" }, { containerId: "kept-1", containerStatus: "exited" });
    containers.set("kept-1", { running: false, labels: { "aethera.config": stampOf(server), ...labels }, hostConfig });
    return String(server._id);
  }

  it("is made anew, hardened, when the host hardens and it was made without", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await kept();
    await serverService.startServer(id, ACTOR_ID);
    expect(mockRemove).toHaveBeenCalledWith("kept-1");
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect((mockDeploy.mock.calls[0][0] as { labels: Record<string, string> }).labels[HARDENED_LABEL]).toBe("true");
    expect((await stored(id)).containerId).toBe("container-1");
  });

  it.each([
    ["its image's label says hardened, but it was made without", {}],
    ["it was made hardened before it had a pids limit", { ...HARDENED_HOST, PidsLimit: 0 }],
  ])("is made anew, hardened, when the host hardens and %s", async (_how, hostConfig) => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await kept({ [HARDENED_LABEL]: "true" }, hostConfig);
    await serverService.startServer(id, ACTOR_ID);
    expect(mockRemove).toHaveBeenCalledWith("kept-1");
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    const made = mockDeploy.mock.calls[0][0] as DeployedConfig;
    expect(made.labels?.[HARDENED_LABEL]).toBe("true");
    expect(made.resources?.pids?.limit).toBe(4096);
    expect((await stored(id)).containerId).toBe("container-1");
  });

  it("is started as it is when the host hardens and it was made hardened", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await kept({ [HARDENED_LABEL]: "true" }, HARDENED_HOST);
    await serverService.startServer(id, ACTOR_ID);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockDeploy).not.toHaveBeenCalled();
    expect(mockStartContainer).toHaveBeenCalledWith(expect.anything(), "kept-1");
  });

  it("is started as it is while the host does not harden", async () => {
    const id = await kept();
    await serverService.startServer(id, ACTOR_ID);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockDeploy).not.toHaveBeenCalled();
    expect(mockStartContainer).toHaveBeenCalledWith(expect.anything(), "kept-1");
  });
});
