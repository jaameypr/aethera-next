import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { EventEmitter } from "node:events";

// ---------------------------------------------------------------------------
// Stand-ins for Docker and the Discord module
// ---------------------------------------------------------------------------

const containers = new Map<
  string,
  {
    running: boolean;
    exitCode?: number;
    /** The settings stamp it was made with. */
    config?: string;
    /** The env it was given beyond its image's own ("NAME=value"). */
    env?: string[];
  }
>();
const removed: string[] = [];

const noSuchContainer = () => Object.assign(new Error("no such container"), { statusCode: 404 });

const fakeDocker = {
  getContainer: (id: string) => ({
    inspect: async () => {
      const c = containers.get(id);
      if (!c) throw noSuchContainer();
      return {
        State: {
          Running: c.running,
          ExitCode: c.exitCode ?? 0,
          OOMKilled: false,
          Status: c.running ? "running" : "exited",
          StartedAt: new Date().toISOString(),
        },
        Image: "sha256:image",
        Config: { Labels: c.config ? { "aethera.config": c.config } : {}, Env: c.env ?? [] },
      };
    },
    stop: async () => {
      const c = containers.get(id);
      if (!c) throw noSuchContainer();
      c.running = false;
    },
    // The host's stop sends the container its stop signal: it ends on it.
    kill: async () => {
      const c = containers.get(id);
      if (!c) throw noSuchContainer();
      if (!c.running) throw Object.assign(new Error("container is not running"), { statusCode: 409 });
      await mockStopSignal(fakeDocker, id);
    },
    remove: async () => {
      if (!containers.delete(id)) throw noSuchContainer();
      removed.push(id);
    },
  }),
  getImage: () => ({ inspect: async () => ({ Config: { Env: [] } }) }),
  listContainers: async () => [],
};

/** The stop signal reaching a container (a kill with it, as the host's stop sends it). */
const mockStopSignal = vi.fn(async (_docker: unknown, id: string) => {
  const c = containers.get(id);
  if (c) c.running = false;
});
const subscriptions: EventEmitter[] = [];
const mockSubscribeEvents = vi.fn(async () => {
  const emitter = new EventEmitter();
  emitter.on("error", () => {}); // like the real one, it never throws on "error"
  subscriptions.push(emitter);
  return emitter;
});
const mockDiscord = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/docker/orchestrator", () => ({
  getDockerClient: vi.fn(async () => fakeDocker),
}));

vi.mock("@pruefertit/docker-orchestrator", async (importOriginal) => {
  const real = await importOriginal<typeof import("@pruefertit/docker-orchestrator")>();
  return {
    subscribeEvents: (...args: unknown[]) => mockSubscribeEvents(...(args as [])),
    // The library's errors are its own: a stop says them as Docker's stop did.
    ContainerAlreadyStoppedError: real.ContainerAlreadyStoppedError,
    ContainerNotFoundError: real.ContainerNotFoundError,
  };
});

vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: (...args: unknown[]) => mockDiscord(...args),
}));

// ---------------------------------------------------------------------------

let events: typeof import("@/lib/docker/event-listener");
let ops: typeof import("@/lib/docker/lifecycle-ops");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let stampOf: (server: import("@/lib/db/models/server").IServer) => string | undefined;
let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  events = await import("@/lib/docker/event-listener");
  ops = await import("@/lib/docker/lifecycle-ops");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  const { deployConfigFromDoc } = await import("@/lib/docker/helpers");
  const { fingerprintDataDir } = await import("@/lib/hosts");
  // The stamp of what the panel would make now: a container made so is current.
  stampOf = (server) => deployConfigFromDoc(server, fingerprintDataDir(server)).labels?.["aethera.config"];
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  containers.clear();
  removed.length = 0;
  mockStopSignal.mockClear();
  mockDiscord.mockClear();
});

let counter = 0;
let clock = Date.now();

async function makeServer(fields: Record<string, unknown> = {}) {
  counter += 1;
  const containerId = `container-${counter}`;
  const doc = await ServerModel.create({
    name: `Server ${counter}`,
    projectKey: "proj",
    identifier: `srv-${counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565 + counter,
    memory: 2048,
    status: "running",
    containerId,
    ...fields,
  });
  // Made from the server's settings as they are: what the panel would make now.
  containers.set(containerId, { running: true, config: stampOf(doc) });
  return { id: doc._id.toString(), containerId, identifier: `srv-${counter}` };
}

/** A Docker event for a server container. Each one gets its own timestamp. */
function event(
  action: string,
  containerId: string,
  attributes: Record<string, string> = {},
  at?: Date,
) {
  clock += 1000;
  const timestamp = at ?? new Date(clock);
  return {
    action,
    actor: {
      id: containerId,
      attributes: { "aethera.type": "minecraft", ...attributes },
    },
    timestamp,
    raw: { timeNano: timestamp.getTime() * 1e6 },
  };
}

const crash = (containerId: string, exitCode = 1, at?: Date) =>
  event("die", containerId, { exitCode: String(exitCode) }, at);

async function stored(id: string) {
  return (await ServerModel.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))!;
}

describe("a server that crashes", () => {
  it("stays running, because Docker restarts it, and the crash is recorded", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent(crash(containerId, 1));

    const doc = await stored(id);
    expect(doc.status).toBe("running");
    expect(doc.crash).toMatchObject({ count: 1, lastExitCode: 1 });
    expect(mockDiscord).toHaveBeenCalledTimes(1);
    expect(mockDiscord.mock.calls[0][1]).toBe("SERVER_ERROR");
    expect(mockStopSignal).not.toHaveBeenCalled();
  });

  it("is stopped after crashing three times in a row", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent(crash(containerId, 1));
    await events.handleContainerEvent(crash(containerId, 1));
    expect((await stored(id)).status).toBe("running");

    await events.handleContainerEvent(crash(containerId, 1));

    expect(mockStopSignal).toHaveBeenCalledTimes(1);
    const doc = await stored(id);
    expect(doc.status).toBe("error");
    expect(doc.containerStatus).toBe("crashed (exit 1), 3 times in a row — stopped");
    expect(doc.crash).toMatchObject({ count: 3, halted: true });
    // The container is kept: its log says what went wrong.
    expect(doc.containerId).toBe(containerId);
    // Two crash notices, then one saying it was stopped.
    expect(mockDiscord).toHaveBeenCalledTimes(3);
    expect(ops.isLifecycleOpActive(id)).toBe(false);
  });

  it("starts counting again after it has run fine for a while", async () => {
    const { id, containerId } = await makeServer();
    const start = Date.now();

    await events.handleContainerEvent(crash(containerId, 1, new Date(start)));
    await events.handleContainerEvent(crash(containerId, 1, new Date(start + 60_000)));
    await events.handleContainerEvent(
      crash(containerId, 1, new Date(start + 60_000 + events.CRASH_STREAK_GAP_MS + 1)),
    );

    const doc = await stored(id);
    expect(doc.status).toBe("running");
    expect(doc.crash.count).toBe(1);
    expect(mockStopSignal).not.toHaveBeenCalled();
  });

  it("names an out-of-memory kill", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent(event("oom", containerId));
    await events.handleContainerEvent(crash(containerId, 137));

    expect((await stored(id)).crash).toMatchObject({ count: 1, lastExitCode: 137 });
    expect(mockDiscord.mock.calls[0][3]).toContain("ran out of memory");
  });

  it("is found by its labels while its container id is not stored yet", async () => {
    const { id, identifier } = await makeServer({ status: "starting", containerId: undefined });

    await events.handleContainerEvent(
      event("die", "brand-new-container", {
        exitCode: "1",
        "aethera.project": "proj",
        "aethera.identifier": identifier,
      }),
    );

    expect((await stored(id)).crash).toMatchObject({ count: 1 });
  });

  it("counts an event only once when the stream replays it", async () => {
    const { id, containerId } = await makeServer();
    const once = crash(containerId, 1);

    await events.handleContainerEvent(once);
    await events.handleContainerEvent({ ...once });

    expect((await stored(id)).crash.count).toBe(1);
    expect(mockDiscord).toHaveBeenCalledTimes(1);
  });
});

describe("a server stopped from inside (\"/stop\" in the game or console)", () => {
  const cleanExit = (containerId: string) => crash(containerId, 0);
  /** A node's id: its servers are reached through its runner. */
  const NODE = new mongoose.Types.ObjectId().toString();

  it("stays stopped instead of being restarted by Docker", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent(cleanExit(containerId));

    // Docker's restart policy brings the container straight back up. Only a
    // stop through Docker makes it leave the container down.
    expect(mockStopSignal).toHaveBeenCalledWith(expect.anything(), containerId);
    const doc = await stored(id);
    expect(doc.status).toBe("stopped");
    expect(doc.containerStatus).toBe("exited");
    // Kept, like after a normal stop: the next start is quick.
    expect(doc.containerId).toBe(containerId);
    expect(doc.crash).toBeUndefined();
    expect(mockDiscord).toHaveBeenCalledTimes(1);
    expect(mockDiscord.mock.calls[0][1]).toBe("SERVER_STOPPED");
    expect(ops.isLifecycleOpActive(id)).toBe(false);
  });

  it("is not shown as running again by the restart Docker had already begun", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent(cleanExit(containerId));
    // Docker's own restart ...
    await events.handleContainerEvent(event("start", containerId));
    expect((await stored(id)).status).toBe("stopped");
    // ... then the events of the stop the panel asked for.
    await events.handleContainerEvent(event("kill", containerId, { signal: "15" }));
    await events.handleContainerEvent(crash(containerId, 143));
    await events.handleContainerEvent(event("stop", containerId));

    const doc = await stored(id);
    expect(doc.status).toBe("stopped");
    expect(doc.crash).toBeUndefined();
    expect(mockDiscord).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["holds an env key the panel now drops", (c: { env?: string[] }) => {
      c.env = ["LD_PRELOAD=/data/x.so"];
    }],
    ["was made from settings that changed since", (c: { config?: string }) => {
      c.config = "settings-before";
    }],
  ])("does not keep a container that %s: a node's runner would start it as it is", async (_what, outdate) => {
    const { id, containerId } = await makeServer();
    outdate(containers.get(containerId)!);

    await events.handleContainerEvent(cleanExit(containerId));

    expect(removed).toEqual([containerId]);
    const doc = await stored(id);
    expect(doc.status).toBe("stopped");
    expect(doc.containerId).toBeUndefined();
    expect(ops.isLifecycleOpActive(id)).toBe(false);
  });

  it("is in error when its container cannot be checked, as after a soft stop: the node's boot must not start it", async () => {
    const { id, containerId } = await makeServer();
    containers.get(containerId)!.config = "settings-before";
    const original = fakeDocker.getContainer;
    const removal = vi.spyOn(fakeDocker, "getContainer").mockImplementation((cid: string) => ({
      ...original(cid),
      remove: async () => {
        throw new Error("docker did not answer");
      },
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await events.handleContainerEvent(cleanExit(containerId));
    } finally {
      removal.mockRestore();
      warn.mockRestore();
    }

    // A server in error is not on its node's list of what to start at a boot.
    const doc = await stored(id);
    expect(doc.status).toBe("error");
    expect(doc.containerStatus).toBe("docker did not answer");
    expect(doc.containerId).toBe(containerId);
    expect(containers.has(containerId)).toBe(true);
    expect(ops.isLifecycleOpActive(id)).toBe(false);
    const { autonomyList } = await import("@/lib/nodes/alone");
    await ServerModel.updateOne({ _id: id }, { $set: { host: NODE, startOnBoot: true } });
    expect((await autonomyList(NODE)).servers).toEqual([]);
  });

  it("stays stopping when its node went away during the check, as after a soft stop: the compare settles it", async () => {
    const { id, containerId } = await makeServer({ host: NODE });
    const { hostFor } = await import("@/lib/hosts");
    const { HostError } = await import("@/host/errors");
    const node = hostFor({ host: NODE }).containers;
    const spies = [
      vi.spyOn(node, "stop").mockResolvedValue(undefined),
      vi.spyOn(node, "inspect").mockResolvedValue({
        state: { running: false, exitCode: 0, oomKilled: false, status: "exited" },
        labels: { "aethera.config": "settings-before" },
      }),
      vi.spyOn(node, "remove").mockRejectedValue(new HostError("HOST_UNREACHABLE", "The node went away")),
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await events.handleContainerEvent(cleanExit(containerId), NODE);
    } finally {
      for (const spy of spies) spy.mockRestore();
      warn.mockRestore();
    }

    const doc = await stored(id);
    expect(doc.status).toBe("stopping");
    expect(doc.containerId).toBe(containerId);
    expect(ops.isLifecycleOpActive(id)).toBe(false);
  });

  it("keeps running when Docker cannot stop it (Docker restarts it anyway)", async () => {
    const { id, containerId } = await makeServer();
    // Refused while it runs: a failure the stop does not ride out, as it
    // does one Docker may get over.
    mockStopSignal.mockRejectedValueOnce(
      Object.assign(new Error("Docker refused the stop signal"), { statusCode: 409 }),
    );

    await events.handleContainerEvent(cleanExit(containerId));

    expect((await stored(id)).status).toBe("running");
    expect(mockDiscord).not.toHaveBeenCalled();
    expect(ops.isLifecycleOpActive(id)).toBe(false);
  });

  it("is left to the panel's own operation while one is running", async () => {
    const { id, containerId } = await makeServer({ status: "starting" });
    const release = ops.holdLifecycleOp(id);

    try {
      await events.handleContainerEvent(cleanExit(containerId));

      expect(mockStopSignal).not.toHaveBeenCalled();
      expect((await stored(id)).status).toBe("starting");
    } finally {
      release();
    }
  });
});

describe("an exit that is not a crash", () => {
  it("ignores the exit of a server that was asked to stop", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent(event("kill", containerId, { signal: "15" }));
    await events.handleContainerEvent(crash(containerId, 143));

    expect((await stored(id)).crash).toBeUndefined();
    expect(mockDiscord).not.toHaveBeenCalled();
  });

  it("ignores the exit of a server the panel is stopping", async () => {
    const { id, containerId } = await makeServer({ status: "stopping" });

    await events.handleContainerEvent(crash(containerId, 1));

    const doc = await stored(id);
    expect(doc.status).toBe("stopping");
    expect(doc.crash).toBeUndefined();
  });
});

describe("while the panel is stopping a server", () => {
  it("a container start does not flip the status back to running", async () => {
    // This is what made the stop button look broken: the server exited, Docker
    // restarted it, and the start event overwrote "stopping" with "running".
    const { id, containerId } = await makeServer({ status: "stopping" });
    const release = ops.holdLifecycleOp(id);

    try {
      await events.handleContainerEvent(event("start", containerId));
      expect((await stored(id)).status).toBe("stopping");
      expect(mockDiscord).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it("stop and destroy events leave the status to the operation", async () => {
    const { id, containerId } = await makeServer({ status: "stopping" });
    const release = ops.holdLifecycleOp(id);

    try {
      await events.handleContainerEvent(event("stop", containerId));
      containers.delete(containerId);
      await events.handleContainerEvent(event("destroy", containerId));

      const doc = await stored(id);
      expect(doc.status).toBe("stopping");
      expect(doc.containerId).toBe(containerId);
    } finally {
      release();
    }
  });
});

describe("changes made outside the panel", () => {
  it("a server stopped with Docker shows as stopped", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent(event("kill", containerId, { signal: "15" }));
    await events.handleContainerEvent(event("stop", containerId));
    await events.handleContainerEvent(crash(containerId, 143));

    const doc = await stored(id);
    expect(doc.status).toBe("stopped");
    expect(doc.crash).toBeUndefined();
    expect(mockDiscord).toHaveBeenCalledTimes(1);
    expect(mockDiscord.mock.calls[0][1]).toBe("SERVER_STOPPED");
  });

  it("a server started with Docker shows as running", async () => {
    const { id, containerId } = await makeServer({ status: "stopped" });

    await events.handleContainerEvent(event("start", containerId));

    expect((await stored(id)).status).toBe("running");
    expect(mockDiscord.mock.calls[0][1]).toBe("SERVER_STARTED");
  });

  it("a removed container leaves the server stopped, without a container id", async () => {
    const { id, containerId } = await makeServer();
    containers.delete(containerId);

    await events.handleContainerEvent(event("destroy", containerId));

    const doc = await stored(id);
    expect(doc.status).toBe("stopped");
    expect("containerId" in doc).toBe(false);
  });

  it("events of containers that are not servers are ignored", async () => {
    const { id, containerId } = await makeServer();

    await events.handleContainerEvent({
      action: "die",
      actor: { id: containerId, attributes: { exitCode: "1" } },
      timestamp: new Date(),
    });

    expect((await stored(id)).crash).toBeUndefined();
  });
});

describe("startEventListener", () => {
  it("subscribes once and does not subscribe again when the stream reports an error", async () => {
    await events.startEventListener();
    await events.startEventListener();
    expect(mockSubscribeEvents).toHaveBeenCalledTimes(1);

    // The subscription reconnects by itself. Subscribing again here used to
    // double the number of streams on every error.
    subscriptions[0].emit("error", new Error("socket hang up"));
    await new Promise((r) => setTimeout(r, 50));

    expect(mockSubscribeEvents).toHaveBeenCalledTimes(1);
  });

  it("handles the events the subscription delivers", async () => {
    const { id, containerId } = await makeServer();

    subscriptions[0].emit("event", crash(containerId, 1));

    await vi.waitFor(async () => {
      expect((await stored(id)).crash).toMatchObject({ count: 1 });
    });
  });
});
