import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IServer } from "@/lib/db/models/server";

// The local host's container calls against a stand-in for Docker: which
// Docker call each one makes, and what it hands back as plain data.

const pkg = vi.hoisted(() => ({
  startContainer: vi.fn(),
  stopContainer: vi.fn(),
  listContainers: vi.fn(),
  tailLogs: vi.fn(),
  getMetrics: vi.fn(),
  streamMetrics: vi.fn(),
  subscribeEvents: vi.fn(),
  pullImage: vi.fn(),
  checkPortAvailable: vi.fn(),
}));

// The library's errors are its own: a stop says them as Docker's stop did.
vi.mock("@pruefertit/docker-orchestrator", async (importOriginal) => {
  const real = await importOriginal<typeof import("@pruefertit/docker-orchestrator")>();
  return {
    ...pkg,
    ContainerAlreadyStoppedError: real.ContainerAlreadyStoppedError,
    ContainerNotFoundError: real.ContainerNotFoundError,
  };
});
vi.mock("@/lib/docker/orchestrator", () => ({ CONTAINER_PREFIX_MC: "aethera-mc-" }));

import { createLocalHost } from "@/host/local";
import { createLocalContainers } from "@/host/local/containers";
import { createLocalRouting } from "@/host/routing";
import { FakeRoutingDocker } from "./fixtures/fake-routing-docker";
import type { LocalRouting } from "@/host/routing";
import { deployConfigFromDoc } from "@/lib/docker/helpers";
import { isContainerNotFound } from "@/host/errors";

const SERVER = { id: "65f000000000000000000001", projectKey: "proj", identifier: "mc" };

function notFound(): Error {
  return Object.assign(new Error("no such container"), { statusCode: 404 });
}

function fakeRouting(calls: string[], domain: string | null = "play.example.org") {
  return {
    domain: vi.fn(async () => domain),
    refresh: vi.fn(async () => {
      calls.push("refresh");
    }),
    beforeStart: vi.fn(async (labels: Record<string, string>) => {
      calls.push(`beforeStart:${labels["aethera.route.proxy"] ?? "-"}`);
    }),
    deployRouted: vi.fn(async (_server: unknown, setup: { proxy: string; proxyOff?: string }, create: (n: string) => Promise<unknown>) => {
      calls.push(`setup:${setup.proxyOff ?? "-"}:${setup.proxy}`);
      return create("aethera-route-proj");
    }),
  } as unknown as LocalRouting & { refresh: ReturnType<typeof vi.fn>; beforeStart: ReturnType<typeof vi.fn>; deployRouted: ReturnType<typeof vi.fn> };
}

function setup(more: { olderFolderRival?: (server: typeof SERVER) => Promise<{ projectKey: string; identifier: string } | null>; routing?: LocalRouting } = {}) {
  const container = {
    inspect: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    logs: vi.fn(),
  };
  const image = { inspect: vi.fn() };
  const docker = {
    getContainer: vi.fn((_id: string) => container),
    getImage: vi.fn((_id: string) => image),
    listContainers: vi.fn(),
    ping: vi.fn().mockResolvedValue("OK"),
  };
  const orchestrator = {
    deploy: vi.fn().mockResolvedValue({ containerId: "c-1", status: "running", name: "x", ports: [] }),
    destroy: vi.fn().mockResolvedValue(undefined),
    health: vi.fn().mockReturnValue({
      daemon: "connected",
      circuit: "closed",
      activeStreams: 0,
      pendingOperations: 0,
    }),
    attach: { send: vi.fn().mockResolvedValue(undefined) },
  };
  const storage = {
    getDataDir: vi.fn(() => "/data/run"),
    getBackupDir: vi.fn(() => "/data/backup"),
    getUploadDir: vi.fn(() => "/data/upload"),
    getServerDataPath: vi.fn((projectKey: string, identifier: string) => `/data/run/${projectKey}-${identifier}`),
    resolveServerDataPath: vi.fn(async (projectKey: string, identifier: string) => `/data/run/${projectKey}-${identifier}`),
    ensureServerDir: vi.fn().mockResolvedValue(undefined),
    deleteServerDir: vi.fn().mockResolvedValue(undefined),
    getServerDirSize: vi.fn().mockResolvedValue(4096),
  };
  const deps = {
    docker: {
      getDockerClient: vi.fn(async () => docker) as never,
      getOrchestrator: vi.fn(async () => orchestrator) as never,
    },
    storage,
    // These tests are about a program that runs on the host itself (see
    // port-probe.test.ts for one in a container), wherever they are run.
    portProbe: { image: async () => null },
    ...(more.olderFolderRival ? { olderFolderRival: more.olderFolderRival } : {}),
  };
  const host = createLocalHost(deps);
  if (more.routing) host.containers = createLocalContainers(deps, more.routing);
  return { host, docker, container, image, orchestrator, storage };
}

beforeEach(() => {
  for (const fn of Object.values(pkg)) fn.mockReset();
});

describe("deploying a server's container", () => {
  it("creates it under the server's name, with the server's folder as its only mount", async () => {
    const { host, orchestrator, storage } = setup();

    const result = await host.containers.deploy(SERVER, {
      preset: "minecraft",
      image: "itzg/minecraft-server",
      tag: "java21",
      env: { EULA: "TRUE" },
      labels: { "aethera.config": "abc" },
    });

    expect(result).toEqual({ containerId: "c-1", status: "running" });
    // With the question whether the server may use a folder of the older naming.
    expect(storage.ensureServerDir).toHaveBeenCalledWith("proj", "mc", expect.any(Function));
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
    expect(orchestrator.deploy.mock.calls[0][0]).toEqual({
      preset: "minecraft",
      image: "itzg/minecraft-server",
      tag: "java21",
      env: { EULA: "TRUE" },
      name: "aethera-mc-proj-mc",
      mounts: [{ type: "bind", source: "/data/run/proj-mc", target: "/data", readOnly: false }],
      labels: {
        "aethera.config": "abc",
        "aethera.type": "minecraft",
        "aethera.identifier": "mc",
        "aethera.project": "proj",
      },
    });
  });

  it("hands Docker exactly the configuration the panel has always built", async () => {
    const { host, orchestrator } = setup();
    const doc = {
      name: "MC",
      projectKey: "proj",
      identifier: "mc",
      runtime: "minecraft",
      serverType: "paper",
      version: "1.21.4",
      image: "itzg/minecraft-server",
      tag: "java21",
      port: 25565,
      rconPort: 25575,
      memory: 4096,
      env: { MOTD: "Hello" },
      properties: {},
    } as unknown as IServer;
    const before = deployConfigFromDoc(doc, "/data/run/proj-mc");

    // What the panel sends: everything but the name and the mount.
    const { name: _name, mounts: _mounts, ...spec } = before;
    await host.containers.deploy(SERVER, spec as never);

    expect(orchestrator.deploy.mock.calls[0][0]).toEqual(before);
  });

  it("cannot be given a name, a mount, or anything else the host decides", async () => {
    const { host, orchestrator } = setup();

    await host.containers.deploy(SERVER, {
      image: "itzg/minecraft-server",
      name: "something-else",
      mounts: [{ type: "bind", source: "/", target: "/host" }],
      privileged: true,
      networkMode: "host",
      labels: { "aethera.identifier": "another", "aethera.project": "other" },
    } as never);

    const config = orchestrator.deploy.mock.calls[0][0];
    expect(config.name).toBe("aethera-mc-proj-mc");
    expect(config.mounts).toEqual([
      { type: "bind", source: "/data/run/proj-mc", target: "/data", readOnly: false },
    ]);
    expect(config).not.toHaveProperty("privileged");
    expect(config).not.toHaveProperty("networkMode");
    expect(config.labels["aethera.identifier"]).toBe("mc");
    expect(config.labels["aethera.project"]).toBe("proj");
  });

  it("replaces a container left behind under the server's name, and tries once more", async () => {
    const { host, orchestrator, docker, container } = setup();
    orchestrator.deploy.mockRejectedValueOnce(
      Object.assign(new Error("deploy failed"), {
        cause: { json: { message: 'Conflict. The container name "/aethera-mc-proj-mc" is already in use' } },
      }),
    );
    vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await host.containers.deploy(SERVER, { image: "x" });

    expect(result.containerId).toBe("c-1");
    expect(docker.getContainer).toHaveBeenCalledWith("aethera-mc-proj-mc");
    expect(container.remove).toHaveBeenCalledWith({ force: true });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(2);
  });

  it("passes on any other failure without touching a container", async () => {
    const { host, orchestrator, container } = setup();
    orchestrator.deploy.mockRejectedValueOnce(new Error("pull access denied"));

    await expect(host.containers.deploy(SERVER, { image: "x" })).rejects.toThrow("pull access denied");
    expect(container.remove).not.toHaveBeenCalled();
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
  });

  it("refuses a server reference that could name another folder", async () => {
    const { host, orchestrator, storage } = setup();

    await expect(
      host.containers.deploy({ ...SERVER, identifier: "../other" }, { image: "x" }),
    ).rejects.toMatchObject({ code: "INVALID_SERVER_REF" });
    expect(storage.ensureServerDir).not.toHaveBeenCalled();
    expect(orchestrator.deploy).not.toHaveBeenCalled();
  });
});

describe("starting a server whose files a move set aside", () => {
  // A move sets the source's folder aside (".aethera-left-<move id>") once
  // the server runs on the target. Should the server be started here again
  // before the move is confirmed or gone back, an empty folder would make a
  // new world over the one that was set aside.
  const MOVE = "65f0000000000000000000f1";
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "aethera-start-aside-"));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  /** The local host on a data directory on disk. */
  function onDisk(more: Parameters<typeof setup>[0] = {}) {
    const parts = setup(more);
    const dirOf = (projectKey: string, identifier: string) => path.join(dataDir, `${projectKey}-${identifier}`);
    parts.storage.getDataDir.mockImplementation(() => dataDir);
    parts.storage.getServerDataPath.mockImplementation(dirOf);
    parts.storage.resolveServerDataPath.mockImplementation(async (projectKey, identifier) => dirOf(projectKey, identifier));
    parts.storage.ensureServerDir.mockImplementation(async (projectKey: string, identifier: string) => {
      await mkdir(dirOf(projectKey, identifier), { recursive: true });
    });
    return { ...parts, dirOf };
  }

  const exists = (file: string) => lstat(file).then(() => true, () => false);

  /** The server's folder, with a world in it, marked for the move and set aside by it. */
  async function setAside(host: ReturnType<typeof setup>["host"], dir: string, server: typeof SERVER): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "level.dat"), "the world");
    await host.transfer.markServer(MOVE, server);
    await host.transfer.setAside(MOVE, path.basename(dir));
  }

  it("is refused while the server has no folder and a move set its files aside, and makes no empty one", async () => {
    const { host, orchestrator, storage, dirOf } = onDisk();
    await setAside(host, dirOf("proj", "mc"), SERVER);

    await expect(host.containers.deploy(SERVER, { image: "x" })).rejects.toMatchObject({
      code: "REFUSED",
      message: "The server's files were set aside by a move; confirm the move or go back first",
    });

    expect(storage.ensureServerDir).not.toHaveBeenCalled();
    expect(orchestrator.deploy).not.toHaveBeenCalled();
    expect(await exists(dirOf("proj", "mc"))).toBe(false);
    expect(await readdir(dataDir)).toEqual([`.aethera-left-${MOVE}`]);
  });

  it("goes ahead when what a move set aside is another server's, even one whose folder had the same name", async () => {
    const { host, orchestrator, dirOf } = onDisk();
    // Project "pro"'s server "j-mc" had the folder "pro-j-mc", which is also
    // the name of project "pro-j"'s server "mc".
    const other = { id: "65f0000000000000000000f2", projectKey: "pro", identifier: "j-mc" };
    const server = { id: "65f0000000000000000000f3", projectKey: "pro-j", identifier: "mc" };
    expect(dirOf(other.projectKey, other.identifier)).toBe(dirOf(server.projectKey, server.identifier));
    await setAside(host, dirOf(other.projectKey, other.identifier), other);

    await expect(host.containers.deploy(server, { image: "x" })).resolves.toEqual({ containerId: "c-1", status: "running" });

    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
    expect(await exists(dirOf("pro-j", "mc"))).toBe(true);
  });

  it("goes ahead when the mark in what was set aside is not of the move that set it aside", async () => {
    const { host, orchestrator, dirOf } = onDisk();
    // A mark the game wrote into another folder, which a move then set aside
    // under its own id: it does not speak for this server.
    const aside = path.join(dataDir, `.aethera-left-${MOVE}`);
    await mkdir(aside);
    await writeFile(
      path.join(aside, ".aethera-move"),
      JSON.stringify({ move: "65f0000000000000000000f9", project: SERVER.projectKey, identifier: SERVER.identifier }),
    );

    await expect(host.containers.deploy(SERVER, { image: "x" })).resolves.toEqual({ containerId: "c-1", status: "running" });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
    expect(await exists(dirOf("proj", "mc"))).toBe(true);
  });

  it("is refused as well when the start writes the server's settings first, and that makes no empty folder (review P5)", async () => {
    // A start writes server.properties from the record before it deploys
    // (applyPropertiesBeforeStart): that write must not make the folder the
    // refusal looks for.
    const { host, orchestrator, dirOf } = onDisk();
    await setAside(host, dirOf("proj", "mc"), SERVER);

    await expect(host.textFiles.create(SERVER, "server.properties", "motd=new\n")).rejects.toMatchObject({
      code: "REFUSED",
      message: "The server's files were set aside by a move; confirm the move or go back first",
    });
    expect(await exists(dirOf("proj", "mc"))).toBe(false);
    await expect(host.containers.deploy(SERVER, { image: "x" })).rejects.toMatchObject({ code: "REFUSED" });
    expect(orchestrator.deploy).not.toHaveBeenCalled();
    expect(await readdir(dataDir)).toEqual([`.aethera-left-${MOVE}`]);
  });

  it("refuses the settings written first for a folder of the older naming that another server could claim (review P5)", async () => {
    const rival = { projectKey: "q", identifier: "mc" };
    const { host, orchestrator, dirOf } = onDisk({ olderFolderRival: async () => rival });
    await mkdir(path.join(dataDir, "mc"));
    await writeFile(path.join(dataDir, "mc", "level.dat"), "a world");

    await expect(host.textFiles.create(SERVER, "server.properties", "motd=new\n")).rejects.toMatchObject({
      code: "REFUSED",
      message: expect.stringMatching(/"mc" of the older naming could be this server's or server q\/mc's/),
    });
    expect(await exists(dirOf("proj", "mc"))).toBe(false);
    expect(orchestrator.deploy).not.toHaveBeenCalled();
    expect(await readdir(dataDir)).toEqual(["mc"]);
  });

  it("writes the settings of a server whose folder is not there yet when nothing speaks against it", async () => {
    const { host, dirOf } = onDisk({ olderFolderRival: async () => null });
    await host.textFiles.create(SERVER, "server.properties", "motd=new\n");
    expect(await readFile(path.join(dirOf("proj", "mc"), "server.properties"), "utf-8")).toBe("motd=new\n");
  });

  it("goes ahead when the server's folder is there, whatever a move set aside", async () => {
    const { host, orchestrator, dirOf } = onDisk();
    await setAside(host, dirOf("proj", "mc"), SERVER);
    await mkdir(dirOf("proj", "mc"));

    await expect(host.containers.deploy(SERVER, { image: "x" })).resolves.toEqual({ containerId: "c-1", status: "running" });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
  });

  it("goes ahead when nothing was set aside, or what was holds no mark of a move", async () => {
    const { host, orchestrator, dirOf } = onDisk();
    await mkdir(path.join(dataDir, `.aethera-left-${MOVE}`));
    await writeFile(path.join(dataDir, `.aethera-left-${MOVE}`, "level.dat"), "no mark");

    await expect(host.containers.deploy(SERVER, { image: "x" })).resolves.toEqual({ containerId: "c-1", status: "running" });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
    expect(await exists(dirOf("proj", "mc"))).toBe(true);
  });
});

describe("looking at a container", () => {
  it("reports its state and the labels it was created with", async () => {
    const { host, container } = setup();
    container.inspect.mockResolvedValue({
      State: { Running: false, ExitCode: 137, OOMKilled: true, Status: "exited", StartedAt: "2026-01-01T00:00:00Z" },
      Config: { Labels: { "aethera.config": "abc" } },
    });

    expect(await host.containers.inspect("c-1")).toEqual({
      state: { running: false, exitCode: 137, oomKilled: true, status: "exited", startedAt: "2026-01-01T00:00:00Z" },
      labels: { "aethera.config": "abc" },
    });
  });

  it("is null for a container that does not exist", async () => {
    const { host, container } = setup();
    container.inspect.mockRejectedValue(notFound());

    expect(await host.containers.inspect("gone")).toBeNull();
  });

  it("fails when Docker cannot be asked, which says nothing about the container", async () => {
    const { host, container } = setup();
    container.inspect.mockRejectedValue(new Error("connect ECONNREFUSED"));

    await expect(host.containers.inspect("c-1")).rejects.toThrow("ECONNREFUSED");
  });

  it("reports no state when Docker sent none", async () => {
    const { host, container } = setup();
    container.inspect.mockResolvedValue({ Config: { Labels: {} } });

    expect(await host.containers.inspect("c-1")).toEqual({ state: null, labels: {} });
  });
});

describe("the env a container was given", () => {
  it("is what it holds beyond its image's own", async () => {
    const { host, docker, container, image } = setup();
    container.inspect.mockResolvedValue({
      Image: "sha256:abc",
      Config: { Env: ["PATH=/data:/usr/bin", "UID=1000", "EULA=TRUE", "LD_PRELOAD=/data/x.so"] },
    });
    image.inspect.mockResolvedValue({ Config: { Env: ["PATH=/usr/local/bin:/usr/bin", "UID=1000"] } });

    // Its own PATH is not the image's; its UID is.
    expect(await host.containers.givenEnv("c-1")).toEqual(["PATH=/data:/usr/bin", "EULA=TRUE", "LD_PRELOAD=/data/x.so"]);
    expect(docker.getImage).toHaveBeenCalledWith("sha256:abc");
  });

  it("is nothing for a container without env, and the image is not asked", async () => {
    const { host, container, image } = setup();
    container.inspect.mockResolvedValue({ Image: "sha256:abc", Config: {} });

    expect(await host.containers.givenEnv("c-1")).toEqual([]);
    expect(image.inspect).not.toHaveBeenCalled();
  });

  it("is null for a container that does not exist", async () => {
    const { host, container } = setup();
    container.inspect.mockRejectedValue(notFound());

    expect(await host.containers.givenEnv("gone")).toBeNull();
  });

  it("fails when the image cannot be looked at: without it, what is the container's own cannot be told", async () => {
    const { host, container, image } = setup();
    container.inspect.mockResolvedValue({ Image: "sha256:abc", Config: { Env: ["EULA=TRUE"] } });
    image.inspect.mockRejectedValue(new Error("connect ECONNREFUSED"));

    await expect(host.containers.givenEnv("c-1")).rejects.toThrow("ECONNREFUSED");
  });
});

describe("starting, stopping and removing a container", () => {
  const NOW = Date.parse("2026-12-14T12:00:00.000Z");

  /**
   * The process of the stand-in container, as a stop meets it: running,
   * restarting until `restartingUntil`, taking its stop signal only from
   * `takesSignalAt` on (a shell first, as itzg's start scripts), dead on
   * SIGKILL unless `unkillable`. What it was sent is in `sent`.
   */
  function processOf(
    container: ReturnType<typeof setup>["container"],
    p: {
      startedAt?: number;
      takesSignalAt?: number;
      stopSignal?: string;
      restartingUntil?: number;
      unkillable?: boolean;
    } = {},
  ) {
    const state = { running: true, sent: [] as { signal: string; at: number }[] };
    const restarting = () => Date.now() < (p.restartingUntil ?? 0);
    container.inspect.mockImplementation(async () => ({
      State: {
        Status: !state.running ? "exited" : restarting() ? "restarting" : "running",
        Running: state.running,
        Restarting: state.running && restarting(),
        StartedAt: new Date(p.startedAt ?? NOW - 3_600_000).toISOString(),
      },
      Config: p.stopSignal ? { StopSignal: p.stopSignal } : {},
    }));
    container.kill.mockImplementation(async ({ signal }: { signal: string }) => {
      if (!state.running) throw Object.assign(new Error("container is not running"), { statusCode: 409 });
      state.sent.push({ signal, at: Date.now() - NOW });
      // Docker takes a kill of a restarting container as "do not restart it".
      if (restarting()) state.running = false;
      else if (signal === "SIGKILL" && !p.unkillable) state.running = false;
      else if (signal === (p.stopSignal ?? "SIGTERM") && Date.now() >= (p.takesSignalAt ?? 0)) state.running = false;
    });
    return state;
  }

  async function withClock(run: () => Promise<void>): Promise<void> {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      await run();
    } finally {
      vi.useRealTimers();
    }
  }

  it("starts through the library, and stops with the container's stop signal", async () => {
    const { host, docker, container } = setup();
    const proc = processOf(container);

    await host.containers.start("c-1");
    await host.containers.stop("c-1", 70);

    expect(pkg.startContainer).toHaveBeenCalledWith(docker, "c-1");
    expect(proc.sent.map((s) => s.signal)).toEqual(["SIGTERM"]);
    expect(proc.running).toBe(false);
  });

  it("sends the stop signal again while the process does not take it yet, as itzg's start scripts (#121)", () =>
    withClock(async () => {
      const { host, container } = setup();
      // A shell as the first process drops the signal until the server takes over.
      const proc = processOf(container, { takesSignalAt: NOW + 3_000 });

      const stopped = host.containers.stop("c-1", 70);
      await vi.advanceTimersByTimeAsync(7_000);
      await stopped;

      // Less often each time (2, 4, 8 s): an image that takes a second signal
      // as "quit now" gets few of them.
      expect(proc.sent.map((s) => s.signal)).toEqual(["SIGTERM", "SIGTERM", "SIGTERM"]);
      expect(proc.sent.map((s) => s.at)).toEqual([0, 2_000, 6_000]);
      expect(proc.running).toBe(false);
    }));

  it("kills it once the timeout has passed since the first signal", () =>
    withClock(async () => {
      const { host, container } = setup();
      const proc = processOf(container, { takesSignalAt: Infinity });

      const stopped = host.containers.stop("c-1", 70);
      await vi.advanceTimersByTimeAsync(69_000);
      expect(proc.sent.some((s) => s.signal === "SIGKILL")).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      await stopped;

      expect(proc.sent.at(-1)).toEqual({ signal: "SIGKILL", at: 70_000 });
      expect(proc.sent.filter((s) => s.signal === "SIGTERM").map((s) => s.at)).toEqual([
        0, 2_000, 6_000, 14_000, 22_000, 30_000, 38_000, 46_000, 54_000, 62_000,
      ]);
      expect(proc.running).toBe(false);
    }));

  it("never sends the kill later than the timeout, however far apart the signals have grown", () =>
    withClock(async () => {
      const { host, container } = setup();
      const proc = processOf(container, { takesSignalAt: Infinity });

      const stopped = host.containers.stop("c-1", 20);
      await vi.advanceTimersByTimeAsync(21_000);
      await stopped;

      expect(proc.sent).toEqual([
        { signal: "SIGTERM", at: 0 },
        { signal: "SIGTERM", at: 2_000 },
        { signal: "SIGTERM", at: 6_000 },
        { signal: "SIGTERM", at: 14_000 },
        { signal: "SIGKILL", at: 20_000 },
      ]);
    }));

  it("rides out a look at the container that Docker fails once", () =>
    withClock(async () => {
      const { host, container } = setup();
      const proc = processOf(container, { takesSignalAt: NOW + 3_000 });
      const look = container.inspect.getMockImplementation()!;
      let looks = 0;
      container.inspect.mockImplementation(async () => {
        looks += 1;
        // The first look after the first signal.
        if (looks === 2) throw Object.assign(new Error("connection reset"), { statusCode: 500 });
        return look();
      });

      const stopped = host.containers.stop("c-1", 70);
      await vi.advanceTimersByTimeAsync(7_000);
      await stopped;

      expect(proc.sent.map((s) => s.signal)).toEqual(["SIGTERM", "SIGTERM", "SIGTERM"]);
      expect(proc.running).toBe(false);
    }));

  it("ends at its timeout, never later, when Docker keeps failing", () =>
    withClock(async () => {
      const { host, container } = setup();
      processOf(container, { takesSignalAt: Infinity });
      const look = container.inspect.getMockImplementation()!;
      let looks = 0;
      container.inspect.mockImplementation(async () => {
        looks += 1;
        if (looks > 1) throw Object.assign(new Error("connection reset"), { statusCode: 500 });
        return look();
      });
      container.kill.mockRejectedValue(Object.assign(new Error("Cannot kill container"), { statusCode: 500 }));

      let settled = false;
      const stopped = host.containers.stop("c-1", 70);
      const failed = expect(stopped).rejects.toThrow("did not stop");
      void stopped.catch(() => {}).finally(() => (settled = true));
      // The kill at 70 s, then its 10 s.
      await vi.advanceTimersByTimeAsync(79_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      await failed;
      expect(container.kill).toHaveBeenLastCalledWith({ signal: "SIGKILL" });
    }));

  it("gives up within a node order's time when even the kill does not end it", () =>
    withClock(async () => {
      const { host, container } = setup();
      processOf(container, { takesSignalAt: Infinity, unkillable: true });

      const stopped = host.containers.stop("c-1", 70);
      const failed = expect(stopped).rejects.toThrow("did not stop");
      // A node's order for it waits the stop's timeout and 60 s more.
      await vi.advanceTimersByTimeAsync(129_000);
      await failed;
    }));

  it("sends the container's own stop signal", () =>
    withClock(async () => {
      const { host, container } = setup();
      const proc = processOf(container, { stopSignal: "SIGINT" });

      await host.containers.stop("c-1", 70);

      expect(proc.sent.map((s) => s.signal)).toEqual(["SIGINT"]);
    }));

  it("waits while Docker restarts the container, so the stop reaches the process that runs", () =>
    withClock(async () => {
      // Docker drops the stop signal for a container it is about to restart: the
      // restart still happens, and the stop then kills the new process after its
      // whole timeout. Seen against Docker 29.6.1 and 20.10.
      const { host, container } = setup();
      const proc = processOf(container, { restartingUntil: NOW + 250, startedAt: NOW + 250 });

      const stopped = host.containers.stop("c-1", 70);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(proc.sent).toEqual([]);
      // Running again: the new process gets a moment to listen for the signal.
      await vi.advanceTimersByTimeAsync(500);
      await stopped;

      expect(proc.sent).toHaveLength(1);
      expect(proc.sent[0].at).toBeGreaterThanOrEqual(1_250);
    }));

  it("gives a process Docker restarted before the stop looked its moment too (#121)", () =>
    withClock(async () => {
      // After an in-game /stop, Docker restarts the container about 100 ms
      // after the exit: by the time the panel's stop looks, the new process
      // already runs, but may not listen for the signal yet.
      const { host, container } = setup();
      const proc = processOf(container, { startedAt: NOW - 200 });

      const stopped = host.containers.stop("c-1", 70);
      await vi.advanceTimersByTimeAsync(700);
      expect(proc.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      await stopped;

      expect(proc.sent).toEqual([{ signal: "SIGTERM", at: 800 }]);
    }));

  it("waits no longer than that moment when Docker's clock is ahead of the panel's", () =>
    withClock(async () => {
      const { host, container } = setup();
      const proc = processOf(container, { startedAt: NOW + 3_600_000 });

      const stopped = host.containers.stop("c-1", 70);
      await vi.advanceTimersByTimeAsync(1_000);
      await stopped;

      expect(proc.sent).toEqual([{ signal: "SIGTERM", at: 1_000 }]);
    }));

  it("stops a container Docker keeps restarting after a while, as before", () =>
    withClock(async () => {
      const { host, container } = setup();
      const proc = processOf(container, { restartingUntil: Infinity });

      const stopped = host.containers.stop("c-1", 70);
      await vi.advanceTimersByTimeAsync(14_000);
      expect(proc.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(3_000);
      await stopped;

      expect(proc.sent).toHaveLength(1);
      expect(proc.running).toBe(false);
    }));

  it("says that a container is stopped already, or gone, as Docker's own stop did", async () => {
    const { host, container } = setup();
    container.inspect.mockResolvedValueOnce({ State: { Status: "exited", Running: false, Restarting: false } });
    container.inspect.mockRejectedValue(notFound());

    await expect(host.containers.stop("c-1", 70)).rejects.toMatchObject({ code: "CONTAINER_ALREADY_STOPPED" });
    const gone = await host.containers.stop("c-2", 70).catch((err: unknown) => err);
    expect(isContainerNotFound(gone)).toBe(true);
    expect(container.kill).not.toHaveBeenCalled();
  });

  it("lets Docker's own errors through, so the caller can tell them apart", async () => {
    const { host } = setup();
    const already = Object.assign(new Error("already running"), { code: "CONTAINER_ALREADY_RUNNING" });
    pkg.startContainer.mockRejectedValue(already);

    await expect(host.containers.start("c-1")).rejects.toBe(already);
  });

  it("removes gracefully: the stop reaches the server, which saves, then the container goes", () =>
    withClock(async () => {
      const { host, container, orchestrator } = setup();
      const proc = processOf(container, { takesSignalAt: NOW + 3_000 });

      const removed = host.containers.remove("c-1", { mode: "graceful", stopTimeoutSeconds: 70 });
      await vi.advanceTimersByTimeAsync(7_000);
      await removed;

      expect(proc.sent.map((s) => s.signal)).toEqual(["SIGTERM", "SIGTERM", "SIGTERM"]);
      expect(orchestrator.destroy).toHaveBeenCalledWith("c-1", { timeout: 70 });
      expect(container.kill.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        orchestrator.destroy.mock.invocationCallOrder[0],
      );
    }));

  const dockerFailed = () => Object.assign(new Error("Cannot kill container: dockerd is busy"), { statusCode: 500 });

  it("removes gracefully also when Docker fails a kill once: the server is not killed before its time", () =>
    withClock(async () => {
      const { host, container, orchestrator } = setup();
      const proc = processOf(container, { takesSignalAt: NOW + 3_000 });
      container.kill.mockImplementationOnce(async () => {
        throw dockerFailed();
      });

      const removed = host.containers.remove("c-1", { mode: "graceful", stopTimeoutSeconds: 70 });
      await vi.advanceTimersByTimeAsync(7_000);
      await removed;

      expect(proc.sent.map((s) => s.signal)).toEqual(["SIGTERM", "SIGTERM"]);
      expect(orchestrator.destroy).toHaveBeenCalledWith("c-1", { timeout: 70 });
    }));

  it("gives a graceful removal whose stop failed before any signal the whole timeout, and says why", () =>
    withClock(async () => {
      const { host, container, orchestrator } = setup();
      container.inspect.mockRejectedValue(dockerFailed());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await host.containers.remove("c-1", { mode: "graceful", stopTimeoutSeconds: 70 });

      expect(container.kill).not.toHaveBeenCalled();
      expect(orchestrator.destroy).toHaveBeenCalledWith("c-1", { timeout: 70 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("c-1"), expect.objectContaining({ statusCode: 500 }));
      warn.mockRestore();
    }));

  it("gives a graceful removal whose stop failed midway the time that is left", () =>
    withClock(async () => {
      const { host, container, orchestrator } = setup();
      processOf(container, { takesSignalAt: Infinity });
      const kill = container.kill.getMockImplementation()!;
      let kills = 0;
      container.kill.mockImplementation(async (options: { signal: string }) => {
        kills += 1;
        // Refused while it runs (paused, say): not a stop that ran to its end.
        if (kills === 2) throw Object.assign(new Error("Container is paused"), { statusCode: 409 });
        return kill(options);
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const removed = host.containers.remove("c-1", { mode: "graceful", stopTimeoutSeconds: 70 });
      await vi.advanceTimersByTimeAsync(3_000);
      await removed;

      expect(orchestrator.destroy).toHaveBeenCalledWith("c-1", { timeout: 68 });
      warn.mockRestore();
    }));

  it("kills at once only after a stop that ran to its end with its kill", () =>
    withClock(async () => {
      const { host, container, orchestrator } = setup();
      const proc = processOf(container, { takesSignalAt: Infinity, unkillable: true });

      const removed = host.containers.remove("c-1", { mode: "graceful", stopTimeoutSeconds: 70 });
      await vi.advanceTimersByTimeAsync(81_000);
      await removed;

      expect(proc.sent.at(-1)).toEqual({ signal: "SIGKILL", at: 70_000 });
      // It had its time: the removal does not wait it again.
      expect(orchestrator.destroy).toHaveBeenCalledWith("c-1", { timeout: 0 });
    }));

  it("replaces after a stop that failed early with Docker's own stop for the time left, and not after one that ran to its end", () =>
    withClock(async () => {
      const { host, container } = setup();
      container.inspect.mockRejectedValueOnce(dockerFailed()).mockRejectedValueOnce(dockerFailed());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await host.containers.remove("c-1", { mode: "replace", stopTimeoutSeconds: 70 });

      expect(container.stop).toHaveBeenCalledWith({ t: 70 });
      expect(container.stop.mock.invocationCallOrder[0]).toBeLessThan(container.remove.mock.invocationCallOrder[0]);
      expect(container.remove).toHaveBeenCalledWith({ force: true });
      warn.mockRestore();

      container.stop.mockClear();
      processOf(container, { takesSignalAt: Infinity, unkillable: true });
      const replaced = host.containers.remove("c-1", { mode: "replace", stopTimeoutSeconds: 70 });
      await vi.advanceTimersByTimeAsync(81_000);
      await replaced;
      expect(container.stop).not.toHaveBeenCalled();
      expect(container.remove).toHaveBeenCalledTimes(2);
    }));

  it("removes a stopped container, and refuses one that runs without touching it (mode stopped, #121)", async () => {
    const { host, container } = setup();
    await host.containers.remove("c-1", { mode: "stopped" });
    expect(container.remove).toHaveBeenCalledWith({ force: false });
    expect(container.stop).not.toHaveBeenCalled();

    container.inspect.mockResolvedValue({ State: { Running: true, Status: "running" } });
    container.remove.mockRejectedValueOnce(
      Object.assign(new Error("You cannot remove a running container abc. Stop the container before attempting removal or force remove"), {
        statusCode: 409,
      }),
    );
    await expect(host.containers.remove("c-1", { mode: "stopped" })).rejects.toMatchObject({
      code: "REFUSED",
      message: "The container is running: it is not removed",
    });
    expect(container.stop).not.toHaveBeenCalled();

    // Another failure is not read as "running".
    container.remove.mockRejectedValueOnce(Object.assign(new Error("boom"), { statusCode: 500 }));
    await expect(host.containers.remove("c-1", { mode: "stopped" })).rejects.toThrow("boom");
  });

  /** Docker's refusal (409) in words of its own, which change from version to version. */
  const refusedWith = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

  it.each([
    ["runs", { Running: true, Status: "running" }],
    ["restarts", { Running: true, Restarting: true, Status: "restarting" }],
    ["waits for its next start", { Running: false, Restarting: true, Status: "restarting" }],
    ["is paused", { Running: true, Paused: true, Status: "paused" }],
  ])("keeps a container that %s by its state, whatever Docker's refusal says (mode stopped)", async (_how, State) => {
    const { host, container } = setup();
    container.remove.mockRejectedValueOnce(refusedWith("conflict: unpause or stop the container first"));
    container.inspect.mockResolvedValue({ State });

    await expect(host.containers.remove("c-1", { mode: "stopped" })).rejects.toMatchObject({
      code: "REFUSED",
      message: "The container is running: it is not removed",
    });
    expect(container.remove).toHaveBeenCalledTimes(1);
    expect(container.stop).not.toHaveBeenCalled();
    expect(container.kill).not.toHaveBeenCalled();
  });

  it("does not say a stopped container runs because the refusal has the word in it (mode stopped)", async () => {
    const { host, container } = setup();
    container.remove.mockRejectedValueOnce(refusedWith("a container is running in the network of this one"));
    container.inspect.mockResolvedValue({ State: { Running: false, Status: "exited" } });
    await expect(host.containers.remove("c-1", { mode: "stopped" })).rejects.toThrow("in the network of this one");

    // Gone while it was looked at: said as any container that is gone.
    container.remove.mockRejectedValueOnce(refusedWith("removal of container c-1 is already in progress"));
    container.inspect.mockRejectedValue(notFound());
    const gone = await host.containers.remove("c-1", { mode: "stopped" }).catch((err: unknown) => err);
    expect(isContainerNotFound(gone)).toBe(true);
  });

  it("removes by force, keeping named volumes", async () => {
    const { host, orchestrator } = setup();

    await host.containers.remove("c-1", { mode: "force" });

    expect(orchestrator.destroy).toHaveBeenCalledWith("c-1", { force: true, removeVolumes: false });
  });

  it("replaces: the stop reaches a server that runs, one already stopped is just removed", () =>
    withClock(async () => {
      const { host, container, orchestrator } = setup();
      const proc = processOf(container, { takesSignalAt: NOW + 3_000 });

      const replaced = host.containers.remove("c-1", { mode: "replace", stopTimeoutSeconds: 70 });
      await vi.advanceTimersByTimeAsync(7_000);
      await replaced;
      expect(proc.sent.map((s) => s.signal)).toEqual(["SIGTERM", "SIGTERM", "SIGTERM"]);
      expect(container.remove).toHaveBeenCalledWith({ force: true });

      await host.containers.remove("c-1", { mode: "replace", stopTimeoutSeconds: 70 });
      expect(proc.sent).toHaveLength(3);
      expect(container.remove).toHaveBeenCalledTimes(2);
      expect(orchestrator.destroy).not.toHaveBeenCalled();
    }));
});

describe("listing containers", () => {
  it("lists every container on the host", async () => {
    const { host, docker } = setup();
    pkg.listContainers.mockResolvedValue([
      {
        id: "c-1",
        name: "aethera-mc-proj-mc",
        image: "itzg/minecraft-server:java21",
        state: "running",
        status: "Up 2 hours",
        ports: [{ privatePort: 25565, publicPort: 25565, type: "tcp" }],
        created: 1_700_000_000,
        extra: "dropped",
      },
    ]);

    expect(await host.containers.list({ all: true })).toEqual([
      {
        id: "c-1",
        name: "aethera-mc-proj-mc",
        image: "itzg/minecraft-server:java21",
        state: "running",
        status: "Up 2 hours",
        ports: [{ privatePort: 25565, publicPort: 25565, type: "tcp" }],
        created: 1_700_000_000,
      },
    ]);
    expect(pkg.listContainers).toHaveBeenCalledWith(docker, true);
  });

  it("lists the running containers that carry a server's labels", async () => {
    const { host, docker } = setup();
    docker.listContainers.mockResolvedValue([
      { Id: "c-9", State: "running", Labels: { "aethera.identifier": "mc", "aethera.project": "proj" } },
      { Id: "c-8", State: "running" },
    ]);

    expect(await host.containers.listRunningServers()).toEqual([
      { id: "c-9", state: "running", labels: { "aethera.identifier": "mc", "aethera.project": "proj" } },
      { id: "c-8", state: "running", labels: {} },
    ]);
    expect(JSON.parse(docker.listContainers.mock.calls[0][0].filters)).toEqual({
      label: ["aethera.identifier"],
      status: ["running"],
    });
  });
});

describe("console, log and metrics of a container", () => {
  it("types a line into the console", async () => {
    const { host, orchestrator } = setup();

    await host.containers.sendLine("c-1", "say hi");

    expect(orchestrator.attach.send).toHaveBeenCalledWith("c-1", "say hi");
  });

  it("returns the end of the log with times as text", async () => {
    const { host, docker } = setup();
    pkg.tailLogs.mockResolvedValue([
      { stream: "stdout", timestamp: new Date("2026-01-01T00:00:00.000Z"), message: "Done!" },
      { stream: "stderr", timestamp: null, message: "no time" },
    ]);

    expect(await host.containers.tailLogs("c-1", 200)).toEqual([
      { stream: "stdout", timestamp: "2026-01-01T00:00:00.000Z", message: "Done!" },
      { stream: "stderr", timestamp: null, message: "no time" },
    ]);
    expect(pkg.tailLogs).toHaveBeenCalledWith(docker, "c-1", 200);
  });

  it.each([
    [1_000_000_000, 5000],
    [5000, 5000],
    [0, 1],
    [-3, 1],
    [2.7, 2],
    [Number.NaN, 200],
    [Number.POSITIVE_INFINITY, 200],
  ])("asks Docker for at most 5000 lines of the log (%s → %s)", async (asked, given) => {
    const { host, docker } = setup();
    pkg.tailLogs.mockResolvedValue([]);

    await host.containers.tailLogs("c-1", asked);

    expect(pkg.tailLogs).toHaveBeenCalledWith(docker, "c-1", given);
  });

  it("reads one metrics sample", async () => {
    const { host } = setup();
    pkg.getMetrics.mockResolvedValue({
      containerId: "c-1",
      timestamp: new Date(1_700_000_000_000),
      cpu: { percent: 150, cores: 4, extra: 1 },
      memory: { usedBytes: 1024, limitBytes: 4096, percent: 25 },
      network: {},
      blockIO: {},
    });

    expect(await host.containers.metrics("c-1")).toEqual({
      time: 1_700_000_000_000,
      cpu: { percent: 150, cores: 4 },
      memory: { usedBytes: 1024, limitBytes: 4096, percent: 25 },
    });
  });

  it("feeds a sink with metrics until stopped", async () => {
    const { host } = setup();
    const stream = Object.assign(new EventEmitter(), { stop: vi.fn() });
    pkg.streamMetrics.mockResolvedValue(stream);
    const sink = { onMetrics: vi.fn(), onError: vi.fn(), onEnd: vi.fn() };

    const handle = await host.containers.followMetrics("c-1", sink);
    stream.emit("data", {
      timestamp: new Date(5),
      cpu: { percent: 1, cores: 2 },
      memory: { usedBytes: 3, limitBytes: 4, percent: 75 },
    });
    stream.emit("error", new Error("broken"));
    stream.emit("end");
    handle.stop();

    // Delivered while the stream emits, not a tick later.
    expect(sink.onMetrics).toHaveBeenCalledWith({
      time: 5,
      cpu: { percent: 1, cores: 2 },
      memory: { usedBytes: 3, limitBytes: 4, percent: 75 },
    });
    expect(sink.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "broken" }));
    expect(sink.onEnd).toHaveBeenCalledTimes(1);
    expect(stream.stop).toHaveBeenCalledTimes(1);
  });

  it("reports container events as plain data", async () => {
    const { host, docker } = setup();
    const subscription = Object.assign(new EventEmitter(), { unsubscribe: vi.fn() });
    pkg.subscribeEvents.mockResolvedValue(subscription);
    const sink = { onEvent: vi.fn(), onError: vi.fn() };

    const handle = await host.containers.watchEvents(sink);
    subscription.emit("event", {
      type: "container",
      action: "die",
      actor: { id: "c-1", attributes: { exitCode: "1", "aethera.type": "minecraft" } },
      timestamp: new Date(1_700_000_000_000),
      raw: { timeNano: 1_700_000_000_000_000_001, status: "die" },
    });
    subscription.emit("error", new Error("dropped"));
    handle.stop();

    expect(pkg.subscribeEvents).toHaveBeenCalledWith(docker, { type: "container" });
    expect(sink.onEvent).toHaveBeenCalledWith({
      action: "die",
      containerId: "c-1",
      attributes: { exitCode: "1", "aethera.type": "minecraft" },
      time: 1_700_000_000_000,
      timeNano: 1_700_000_000_000_000_001,
    });
    expect(sink.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "dropped" }));
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does not start watching when Docker cannot be asked", async () => {
    const { host } = setup();
    pkg.subscribeEvents.mockRejectedValue(new Error("connect ENOENT /var/run/docker.sock"));

    await expect(
      host.containers.watchEvents({ onEvent: vi.fn(), onError: vi.fn() }),
    ).rejects.toThrow("ENOENT");
  });

  it("pulls an image", async () => {
    const { host, docker } = setup();

    await host.containers.pullImage("itzg/minecraft-server:java21");

    expect(pkg.pullImage).toHaveBeenCalledWith(docker, "itzg/minecraft-server:java21");
  });
});

describe("is this port free on the host", () => {
  const published = (id: string, name: string, port: number, type = "tcp") => ({
    id,
    name,
    image: "x",
    state: "running",
    status: "Up",
    ports: [{ privatePort: port, publicPort: port, type }],
    created: 0,
  });

  it("is free when no container publishes it and nothing listens on it", async () => {
    const { host } = setup();
    pkg.listContainers.mockResolvedValue([published("c-2", "other", 25570)]);
    pkg.checkPortAvailable.mockResolvedValue(true);

    expect(await host.ports.check(25565)).toEqual({ status: "free" });
    expect(pkg.checkPortAvailable).toHaveBeenCalledWith(25565);
  });

  it("is taken when a container publishes it, and names the container", async () => {
    const { host } = setup();
    pkg.listContainers.mockResolvedValue([published("c-2", "aethera-mc-proj-other", 25565)]);
    pkg.checkPortAvailable.mockResolvedValue(true);

    expect(await host.ports.check(25565)).toEqual({
      status: "taken",
      by: "container",
      container: "aethera-mc-proj-other",
    });
  });

  it("does not count the container that is to be ignored", async () => {
    const { host } = setup();
    pkg.listContainers.mockResolvedValue([published("c-own", "aethera-mc-proj-mc", 25565)]);
    pkg.checkPortAvailable.mockResolvedValue(true);

    expect(await host.ports.check(25565, { ignoreContainerId: "c-own" })).toEqual({ status: "free" });
  });

  it("does not count a UDP port of the same number", async () => {
    const { host } = setup();
    pkg.listContainers.mockResolvedValue([published("c-2", "voice", 25565, "udp")]);
    pkg.checkPortAvailable.mockResolvedValue(true);

    expect(await host.ports.check(25565)).toEqual({ status: "free" });
  });

  it("does not count a port a container only exposes without publishing it", async () => {
    const { host } = setup();
    pkg.listContainers.mockResolvedValue([
      { ...published("c-2", "internal", 25565), ports: [{ privatePort: 25565, type: "tcp" }] },
    ]);
    pkg.checkPortAvailable.mockResolvedValue(true);

    expect(await host.ports.check(25565)).toEqual({ status: "free" });
  });

  it("is taken when something listens on it where the panel runs", async () => {
    const { host } = setup();
    pkg.listContainers.mockResolvedValue([]);
    pkg.checkPortAvailable.mockResolvedValue(false);

    expect(await host.ports.check(3000)).toEqual({ status: "taken", by: "listener" });
  });

  it("is unknown, not free, when Docker cannot be asked", async () => {
    const { host } = setup();
    pkg.listContainers.mockRejectedValue(new Error("connect ECONNREFUSED"));
    pkg.checkPortAvailable.mockResolvedValue(true);

    expect(await host.ports.check(25565)).toEqual({
      status: "unknown",
      reason: "connect ECONNREFUSED",
    });
  });

  it("is still taken when Docker cannot be asked but something listens on it", async () => {
    const { host } = setup();
    pkg.listContainers.mockRejectedValue(new Error("connect ECONNREFUSED"));
    pkg.checkPortAvailable.mockResolvedValue(false);

    expect(await host.ports.check(25565)).toEqual({ status: "taken", by: "listener" });
  });

  it.each([0, -1, 65536, 1.5, Number.NaN])("refuses %s as a port", async (port) => {
    const { host } = setup();

    await expect(host.ports.check(port)).rejects.toThrow("Not a port number");
  });
});

describe("the server's folder and the host itself", () => {
  it("creates, measures and removes the folder of the server it is given", async () => {
    const { host, storage } = setup();

    expect(await host.serverDir.ensure(SERVER)).toEqual({ movedAside: null });
    expect(await host.serverDir.size(SERVER)).toBe(4096);
    await host.serverDir.remove(SERVER);

    // A new server's folder never takes over one of the older naming, nor one
    // a deleted server left (moved aside); the others ask whether the server
    // may use one.
    expect(storage.ensureServerDir).toHaveBeenCalledWith("proj", "mc", undefined, {
      newServer: true,
      onMovedAside: expect.any(Function),
    });
    expect(storage.getServerDirSize).toHaveBeenCalledWith("proj", "mc", expect.any(Function));
    expect(storage.deleteServerDir).toHaveBeenCalledWith("proj", "mc", expect.any(Function));
  });

  it("refuses a folder call for a server reference that is not one", async () => {
    const { host, storage } = setup();

    await expect(host.serverDir.remove({ ...SERVER, projectKey: ".." })).rejects.toMatchObject({
      code: "INVALID_SERVER_REF",
    });
    expect(storage.deleteServerDir).not.toHaveBeenCalled();
  });

  it("says whether Docker answers, and how Docker is", async () => {
    const { host, docker } = setup();

    await expect(host.system.ping()).resolves.toBeUndefined();
    expect(docker.ping).toHaveBeenCalled();
    expect(await host.system.health()).toEqual({
      daemon: "connected",
      circuit: "closed",
      activeStreams: 0,
      pendingOperations: 0,
    });
  });

  it("reports uptime and memory as numbers", async () => {
    const { host } = setup();

    expect(await host.system.uptimeSeconds()).toBeGreaterThan(0);
    const memory = await host.system.memory();
    expect(memory.total).toBeGreaterThan(0);
    expect(memory.free).toBeGreaterThan(0);
    expect(memory.free).toBeLessThanOrEqual(memory.total);
  });

  it("is the local host", () => {
    expect(setup().host.id).toBe("local");
  });
});


describe("routed servers", () => {
  const ROUTE_LABEL = "aethera.route.proxy";
  const BASE = { image: "itzg/minecraft-server", tag: "java21", env: { EULA: "TRUE" } };

  it("deploys a server without routing exactly as before", async () => {
    const calls: string[] = [];
    const routing = fakeRouting(calls);
    const { host, orchestrator } = setup({ routing });

    await host.containers.deploy(SERVER, { ...BASE, labels: { "aethera.config": "abc" } });

    expect(routing.deployRouted).not.toHaveBeenCalled();
    const config = orchestrator.deploy.mock.calls[0][0] as Record<string, unknown>;
    expect(config).not.toHaveProperty("networks");
    expect(config).not.toHaveProperty("routing");
    expect(config).not.toHaveProperty("proxyOff");
    expect(Object.keys(config.labels as object).filter((key) => key.startsWith("aethera.route."))).toEqual([]);
    expect(calls).toEqual(["refresh"]);
  });

  it("deploys a routed server on its project's network only, labelled with its kind", async () => {
    const calls: string[] = [];
    const routing = fakeRouting(calls);
    const { host, orchestrator } = setup({ routing });

    await host.containers.deploy(SERVER, {
      ...BASE,
      routing: { proxy: "none" },
    });

    const config = orchestrator.deploy.mock.calls[0][0] as Record<string, unknown>;
    expect(config.networks).toEqual({ "aethera-route-proj": {} });
    expect(config).not.toHaveProperty("routing");
    expect((config.labels as Record<string, string>)[ROUTE_LABEL]).toBe("none");
    expect(calls).toEqual(["setup:-:none", "refresh"]);
  });

  it("keeps a routed server's RCON and UDP ports, and refuses 25565/tcp for it", async () => {
    const { host, orchestrator } = setup({ routing: fakeRouting([]) });
    const rcon = { container: 25575, host: 25575 };
    const voice = { container: 24454, host: 24454, protocol: "udp" as const };

    await host.containers.deploy(SERVER, { ...BASE, routing: { proxy: "none" }, ports: [rcon, voice] });
    expect((orchestrator.deploy.mock.calls[0][0] as { ports: unknown }).ports).toEqual([rcon, voice]);

    await expect(
      host.containers.deploy(SERVER, { ...BASE, routing: { proxy: "none" }, ports: [{ container: 25565, host: 25565 }] }),
    ).rejects.toMatchObject({ code: "REFUSED", message: "Port 25565 is the router's on this host" });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);

    await host.containers.deploy(SERVER, {
      ...BASE,
      routing: { proxy: "none" },
      ports: [{ container: 25565, host: 25565, protocol: "udp" }],
    });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(2);
  });

  it("refuses a routed server that publishes its own game port on TCP, on any host port", async () => {
    const { host, orchestrator, storage } = setup({ routing: fakeRouting([]) });
    const refused = (port: number) => ({
      code: "REFUSED",
      message: `A routed server does not publish its game port (${port}/tcp): players reach it through the router`,
    });

    // No SERVER_PORT: the game listens on 25565 in its container.
    await expect(
      host.containers.deploy(SERVER, { ...BASE, routing: { proxy: "paper" }, ports: [{ container: 25565, host: 30001 }] }),
    ).rejects.toMatchObject(refused(25565));
    await expect(
      host.containers.deploy(SERVER, {
        ...BASE,
        env: { SERVER_PORT: "25570" },
        routing: { proxy: "paper" },
        ports: [{ container: 25575, host: 25575 }, { container: 25570, host: 25570, protocol: "tcp" }],
      }),
    ).rejects.toMatchObject(refused(25570));
    // A SERVER_PORT that is no port: the game falls back to 25565.
    await expect(
      host.containers.deploy(SERVER, {
        ...BASE,
        env: { SERVER_PORT: "abc" },
        routing: { proxy: "none" },
        ports: [{ container: 25565, host: 30002 }],
      }),
    ).rejects.toMatchObject(refused(25565));
    expect(orchestrator.deploy).not.toHaveBeenCalled();
    expect(storage.ensureServerDir).not.toHaveBeenCalled();

    // UDP on the game's port, another container port, and a server that is not routed stay possible.
    await host.containers.deploy(SERVER, {
      ...BASE,
      env: { SERVER_PORT: "25570" },
      routing: { proxy: "paper" },
      ports: [{ container: 25570, host: 25570, protocol: "udp" }, { container: 25565, host: 30003 }],
    });
    await host.containers.deploy(SERVER, { ...BASE, ports: [{ container: 25565, host: 30001 }] });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(2);
  });

  it("refuses a routed deploy while routing is off on the host", async () => {
    const calls: string[] = [];
    const { host, orchestrator, storage } = setup({ routing: fakeRouting(calls, null) });

    await expect(host.containers.deploy(SERVER, { ...BASE, routing: { proxy: "paper" } })).rejects.toMatchObject({
      code: "REFUSED",
      message: "Routing is off on this host",
    });
    expect(orchestrator.deploy).not.toHaveBeenCalled();
    expect(storage.ensureServerDir).not.toHaveBeenCalled();
  });

  it("refuses host port 25565 on a routing host, and takes it where routing is off", async () => {
    const spec = { ...BASE, ports: [{ container: 25565, host: 25565 }] };
    const on = setup({ routing: fakeRouting([]) });
    await expect(on.host.containers.deploy(SERVER, spec)).rejects.toMatchObject({
      code: "REFUSED",
      message: "Port 25565 is the router's on this host",
    });
    expect(on.orchestrator.deploy).not.toHaveBeenCalled();
    // Another port, and UDP on 25565, stay possible.
    await on.host.containers.deploy(SERVER, { ...BASE, ports: [{ container: 25565, host: 25566 }, { container: 25565, host: 25565, protocol: "udp" }] });
    expect(on.orchestrator.deploy).toHaveBeenCalledTimes(1);

    const off = setup({ routing: fakeRouting([], null) });
    await off.host.containers.deploy(SERVER, spec);
    expect(off.orchestrator.deploy).toHaveBeenCalledTimes(1);
  });

  it("drops a caller's aethera.route.* labels", async () => {
    const { host, orchestrator } = setup({ routing: fakeRouting([]) });

    await host.containers.deploy(SERVER, {
      ...BASE,
      labels: { [ROUTE_LABEL]: "paper", "aethera.route.other": "x", keep: "me" },
    });

    expect((orchestrator.deploy.mock.calls[0][0] as { labels: object }).labels).toEqual({
      keep: "me",
      "aethera.type": "minecraft",
      "aethera.identifier": "mc",
      "aethera.project": "proj",
    });
  });

  it("writes the kind's file before a labelled container starts, and refreshes after", async () => {
    const calls: string[] = [];
    const { host, container } = setup({ routing: fakeRouting(calls) });
    container.inspect.mockResolvedValue({ Config: { Labels: { [ROUTE_LABEL]: "fabric" } } });
    pkg.startContainer.mockImplementation(async () => {
      calls.push("docker-start");
    });

    await host.containers.start("c-1");

    expect(calls).toEqual(["beforeStart:fabric", "docker-start", "refresh"]);
  });

  it("starts a container as before on a host that does not route: no look at its labels, no PROXY file", async () => {
    const calls: string[] = [];
    const { host, container } = setup({ routing: fakeRouting(calls, null) });
    container.inspect.mockResolvedValue({ Config: { Labels: { [ROUTE_LABEL]: "paper" } } });

    await host.containers.start("c-1");

    expect(container.inspect).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(pkg.startContainer).toHaveBeenCalledTimes(1);
  });

  it("refreshes the routes after a remove", async () => {
    const calls: string[] = [];
    const { host, orchestrator } = setup({ routing: fakeRouting(calls) });
    orchestrator.destroy.mockImplementation(async () => {
      calls.push("destroy");
    });

    await host.containers.remove("c-1", { mode: "force" });

    expect(calls).toEqual(["destroy", "refresh"]);
  });

  describe("on a disk", () => {
    let dataDir: string;
    beforeEach(async () => {
      dataDir = await mkdtemp(path.join(os.tmpdir(), "aethera-routed-"));
    });
    afterEach(async () => {
      await rm(dataDir, { recursive: true, force: true });
    });

    async function routedHost() {
      const fake = new FakeRoutingDocker();
      const parts = setup();
      const dirOf = (projectKey: string, identifier: string) => path.join(dataDir, `${projectKey}-${identifier}`);
      parts.storage.getDataDir.mockImplementation(() => dataDir);
      parts.storage.getServerDataPath.mockImplementation(dirOf);
      parts.storage.ensureServerDir.mockImplementation(async (projectKey: string, identifier: string) => {
        await mkdir(dirOf(projectKey, identifier), { recursive: true });
      });
      const deps = {
        docker: {
          getDockerClient: async () => parts.docker as never,
          getOrchestrator: async () => parts.orchestrator as never,
        },
        storage: parts.storage,
        portProbe: { image: async () => null },
      };
      const routing = createLocalRouting(deps, { hostId: "host-1", docker: fake });
      await routing.apply({ domain: "play.test", routes: [] });
      const containers = createLocalContainers(deps, routing);
      return { ...parts, fake, routing, containers, dir: dirOf("proj", "mc") };
    }

    it("turns the old kind off and writes the new file, both before the container is made", async () => {
      const { containers, orchestrator, dir, routing } = await routedHost();
      const paper = path.join(dir, "config", "paper-global.yml");
      await mkdir(path.dirname(paper), { recursive: true });
      await writeFile(paper, "proxies:\n  proxy-protocol: true\n");
      const seen: { paper?: string; fabric?: string } = {};
      orchestrator.deploy.mockImplementation(async () => {
        seen.paper = await readFile(paper, "utf-8");
        seen.fabric = await readFile(path.join(dir, "config", "proxy_protocol_support.json"), "utf-8");
        return { containerId: "c-1", status: "running", name: "x", ports: [] };
      });

      await containers.deploy(SERVER, { ...BASE, routing: { proxy: "fabric" }, proxyOff: "paper" });

      expect(seen.paper).toContain("proxy-protocol: false");
      expect(JSON.parse(seen.fabric!)).toMatchObject({ enableProxyProtocol: true });
      expect((orchestrator.deploy.mock.calls[0][0] as { labels: Record<string, string> }).labels[ROUTE_LABEL]).toBe("fabric");
      routing.stop();
    });

    it("creates no container and publishes no route when the PROXY file cannot be written", async () => {
      const { containers, orchestrator, dir, routing, fake } = await routedHost();
      // A folder where the file belongs.
      await mkdir(path.join(dir, "config", "proxy_protocol_support.json"), { recursive: true });

      await expect(containers.deploy(SERVER, { ...BASE, routing: { proxy: "fabric" } })).rejects.toBeDefined();

      expect(orchestrator.deploy).not.toHaveBeenCalled();
      const routes = path.join(dataDir, ".aethera-router", "routes", "routes.json");
      const mappings = JSON.parse(await readFile(routes, "utf-8")).mappings;
      expect(mappings).toEqual({});
      expect(fake.calls.filter((call) => call.startsWith("createContainer aethera-mc"))).toEqual([]);
      routing.stop();
    });

    it("fails the routed deploy cleanly for a paper-global.yml larger than 32 KiB, and leaves the file alone", async () => {
      const { containers, orchestrator, dir, routing, fake } = await routedHost();
      const paper = path.join(dir, "config", "paper-global.yml");
      const big = `${"- [a, b, c, d, e, f, g, h]\n".repeat(1_300)}`;
      await mkdir(path.dirname(paper), { recursive: true });
      await writeFile(paper, big);

      await expect(containers.deploy(SERVER, { ...BASE, routing: { proxy: "paper" } })).rejects.toMatchObject({
        code: "TOO_LARGE",
        message: expect.stringContaining("config/paper-global.yml is larger than 32 KiB"),
      });

      expect(orchestrator.deploy).not.toHaveBeenCalled();
      expect(fake.calls.filter((call) => call.startsWith("createContainer aethera-mc"))).toEqual([]);
      expect(await readFile(paper, "utf-8")).toBe(big);
      routing.stop();
    });
  });
});
