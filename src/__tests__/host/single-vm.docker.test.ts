import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";

// One machine, as it is installed today, against a real Docker: the panel's
// services on one side, a real container on the other, nothing in between
// that stands in for Docker. The game server is a stand-in (see
// fixtures/stand-in-server): what is checked here is the panel, not the game.
//
// Not part of the normal run. It makes containers named aethera-mc-nodes-test-…
// and the network aethera-net, so run it against a Docker of its own:
//
//   docker build -t nodes-test-mc:stable src/__tests__/host/fixtures/stand-in-server
//   NODES_TEST_DOCKER_SERVERS=1 npx vitest run src/__tests__/host/single-vm.docker.test.ts
//
// It needs to run where Docker runs (the folders it makes are mounted into
// the containers), as a user who may hand a folder to another user. One way
// on a machine whose Docker must not be touched: a privileged container with
// a Docker of its own (docker:dind, or docker.io installed in a Node image),
// started with --init, the checkout copied into it and `npm ci` run there.
//
// The backups take all three paths: directly, in the backup worker, and
// handed to the async-backups module (a stand-in for the module answers the
// request; the panel's side is checked, not the module's archive).

const ENABLED = process.env.NODES_TEST_DOCKER_SERVERS === "1";
const IMAGE = process.env.NODES_TEST_SERVER_IMAGE ?? "nodes-test-mc";
const TAG = process.env.NODES_TEST_SERVER_TAG ?? "stable";

const PROJECT_KEY = "nodes-test";
const IDENTIFIER = "smoke";
const CONTAINER_NAME = `aethera-mc-${PROJECT_KEY}-${IDENTIFIER}`;
const OWNER = new mongoose.Types.ObjectId().toString();
const MEMORY_MB = 512;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(
  what: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 45_000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(250);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "0.0.0.0", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

const SAVING_OFF = "Automatic saving is now disabled";
const SAVED = "Saved the game";
const SAVING_ON = "Automatic saving is now enabled";

describe.skipIf(!ENABLED)("a single machine, against a real Docker", () => {
  let servers: typeof import("@/lib/services/server.service");
  let files: typeof import("@/lib/services/file.service");
  let addons: typeof import("@/lib/services/addon.service");
  let backups: typeof import("@/lib/services/backup.service");
  let strategy: typeof import("@/lib/services/backup-strategy.service");
  let hosts: typeof import("@/lib/hosts");
  let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
  let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
  let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
  let InstalledModuleModel: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
  let docker: Awaited<ReturnType<typeof import("@/lib/docker/orchestrator").getDockerClient>>;

  let mongo: MongoMemoryServer;
  let root: string;
  let serverDir: string;
  let serverId: string;
  let port: number;
  let containerId: string;
  let workerBackupId: string;

  const record = async () => (await ServerModel.findById(serverId).lean())!;
  const inspect = () => docker.getContainer(containerId).inspect();
  const running = async () => (await inspect()).State.Running;
  const log = async () => (await servers.fetchLogs(serverId, 200)).map((e) => e.message).join("\n");
  const logSays = (text: string) => until(`the log to say "${text}"`, async () => (await log()).includes(text));
  // A user stops a server that is up, not one whose process has only just
  // been started (it would not yet listen for the stop signal).
  const startAndWait = async () => {
    const before = count(await log().catch(() => ""), "Done (0.1s)!");
    const started = await servers.startServer(serverId, OWNER);
    containerId = started.containerId;
    await until("the server to be up", async () => count(await log(), "Done (0.1s)!") > before);
  };

  async function removeTestContainers() {
    const left: { Id: string }[] = await docker.listContainers({
      all: true,
      filters: JSON.stringify({ label: [`aethera.project=${PROJECT_KEY}`] }),
    });
    for (const container of left) {
      await docker
        .getContainer(container.Id)
        .remove({ force: true })
        .catch(() => {});
    }
  }

  beforeAll(async () => {
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };

    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    root = await mkdtemp(path.join(os.tmpdir(), "aethera-single-vm-"));
    process.env.AETHERA_DATA_DIR = path.join(root, "run");
    process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
    process.env.AETHERA_WORLD_UPLOAD_DIR = path.join(root, "upload");
    process.env.AETHERA_WORKER_SCRIPT = path.resolve("scripts/backup-worker.js");
    // A server may run only an allowed image: the stand-in is allowed here.
    process.env.AETHERA_ALLOWED_IMAGES = IMAGE;
    serverDir = path.join(root, "run", `${PROJECT_KEY}-${IDENTIFIER}`);

    servers = await import("@/lib/services/server.service");
    files = await import("@/lib/services/file.service");
    addons = await import("@/lib/services/addon.service");
    backups = await import("@/lib/services/backup.service");
    strategy = await import("@/lib/services/backup-strategy.service");
    hosts = await import("@/lib/hosts");
    ServerModel = (await import("@/lib/db/models/server")).ServerModel;
    BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
    AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
    InstalledModuleModel = (await import("@/lib/db/models/installed-module")).InstalledModuleModel;
    docker = await (await import("@/lib/docker/orchestrator")).getDockerClient();
    await (await import("@/lib/db/connection")).connectDB();

    const image = `${IMAGE}:${TAG}`;
    const known = await docker
      .getImage(image)
      .inspect()
      .then(
        () => true,
        () => false,
      );
    if (!known) throw new Error(`The image ${image} is not on this machine: build the stand-in first`);

    const { ProjectModel } = await import("@/lib/db/models/project");
    await ProjectModel.collection.insertOne({
      name: "Nodes test",
      key: PROJECT_KEY,
      owner: new mongoose.Types.ObjectId(OWNER),
      members: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await removeTestContainers();
    port = await freePort();

    // What the panel does when it starts: follow Docker's events.
    await (await import("@/lib/docker/event-listener")).startEventListener();
  }, 120_000);

  afterAll(async () => {
    if (!ENABLED) return;
    await removeTestContainers();
    await mongoose.disconnect();
    await mongo.stop();
    await rm(root, { recursive: true, force: true });
    delete process.env.AETHERA_DATA_DIR;
    delete process.env.AETHERA_BACKUP_DIR;
    delete process.env.AETHERA_WORLD_UPLOAD_DIR;
    delete process.env.AETHERA_WORKER_SCRIPT;
    delete process.env.AETHERA_ALLOWED_IMAGES;
  }, 120_000);

  it("creates a server: a record and a folder, no container yet", async () => {
    const server = await servers.createServer(
      PROJECT_KEY,
      {
        name: "Smoke",
        identifier: IDENTIFIER,
        runtime: "minecraft",
        image: IMAGE,
        tag: TAG,
        port,
        memory: MEMORY_MB,
      } as Parameters<typeof servers.createServer>[1],
      OWNER,
    );
    serverId = String(server._id);

    expect(server.status).toBe("stopped");
    expect(server.containerId).toBeUndefined();
    expect(server.host).toBeUndefined();
    expect(await exists(serverDir)).toBe(true);
  }, 60_000);

  it("starts it: a container with the server's name, folder, port and limits, and nothing more", async () => {
    ({ containerId } = await servers.startServer(serverId, OWNER));

    const data = await inspect();
    expect(data.Name).toBe(`/${CONTAINER_NAME}`);
    expect(data.State.Running).toBe(true);
    const mounts = data.Mounts as { Source: string; Destination: string; RW: boolean }[];
    expect(mounts.map((m) => [m.Source, m.Destination, m.RW])).toEqual([[serverDir, "/data", true]]);
    expect(data.HostConfig.PortBindings).toEqual({ [`${port}/tcp`]: [expect.objectContaining({ HostPort: String(port) })] });
    expect(data.HostConfig.RestartPolicy?.Name).toBe("unless-stopped");
    expect(data.HostConfig.Memory).toBe((MEMORY_MB + 1024) * 1024 * 1024);
    expect(data.HostConfig.Privileged).toBe(false);
    expect(data.HostConfig.NetworkMode).not.toBe("host");
    expect(data.Config.Labels).toMatchObject({
      "aethera.type": "minecraft",
      "aethera.project": PROJECT_KEY,
      "aethera.identifier": IDENTIFIER,
    });

    const server = await record();
    expect(server.status).toBe("running");
    expect(server.containerId).toBe(containerId);
  }, 120_000);

  it("tells the env the container was given from what its image sets, and finds nothing in it the panel drops", async () => {
    const given = await hosts.getLocalHost().containers.givenEnv(containerId);
    const image = await docker.getImage((await inspect()).Image).inspect();
    const own: string[] = image.Config?.Env ?? [];

    // The stand-in's image sets PATH (and Node's versions): the image's, not given.
    expect(own.some((entry) => entry.startsWith("PATH="))).toBe(true);
    for (const entry of own) expect(given).not.toContain(entry);
    expect(given).toContain("EULA=TRUE");
    expect((await servers.getServerStatus(serverId)).envOutdated).toBe(false);
  }, 60_000);

  it("shows the server's log", async () => {
    await logSays("Done (0.1s)!");
  }, 60_000);

  it("sends a console line to the server", async () => {
    await servers.sendConsoleCommand(serverId, "say hello from the panel");

    await logSays("[Server] hello from the panel");
  }, 60_000);

  it("follows the log while it is written", async () => {
    const seen: string[] = [];
    let ended = false;
    const follower = await hosts.getLocalHost().containers.followLogs(
      containerId,
      { tail: 5 },
      { onLine: (line) => seen.push(line.message), onEnd: () => (ended = true) },
    );
    try {
      await servers.sendConsoleCommand(serverId, "say a line while following");

      await until("the followed log to show the new line", async () =>
        seen.some((line) => line.includes("a line while following")),
      );
      expect(ended).toBe(false);
    } finally {
      follower.stop();
    }
  }, 60_000);

  it("reports what the container uses, once and as a stream", async () => {
    const containers = hosts.getLocalHost().containers;

    const once = await containers.metrics(containerId);
    expect(once.memory.usedBytes).toBeGreaterThan(0);
    expect(once.memory.limitBytes).toBe((MEMORY_MB + 1024) * 1024 * 1024);

    const stream: number[] = [];
    const follower = await containers.followMetrics(containerId, {
      onMetrics: (metrics) => stream.push(metrics.memory.usedBytes),
      onError: () => {},
      onEnd: () => {},
    });
    try {
      await until("metrics to arrive", async () => stream.length > 0);
      expect(stream[0]).toBeGreaterThan(0);
    } finally {
      follower.stop();
    }
  }, 60_000);

  it("reads the files the server wrote, and the server reads what the panel wrote", async () => {
    expect((await files.readFile(serverId, "world/level.dat")).content).toBe("level data");
    expect((await files.getFileTree(serverId)).map((node) => node.name)).toContain("world");

    await files.writeFile(serverId, "notes.txt", "written by the panel");
    await servers.sendConsoleCommand(serverId, "cat notes.txt");

    await logSays("cat notes.txt: written by the panel");
  }, 60_000);

  it("knows the server's port is taken on this host, except for the server itself", async () => {
    const ports = hosts.getLocalHost().ports;

    expect(await ports.check(port)).toEqual({
      status: "taken",
      by: "container",
      container: CONTAINER_NAME,
    });
    expect(await ports.check(port, { ignoreContainerId: containerId })).toEqual({ status: "free" });
    expect(await ports.check(await freePort())).toEqual({ status: "free" });

    expect(await servers.isPortAvailable(port)).toBe(false);
    await expect(
      servers.createServer(
        PROJECT_KEY,
        { name: "Second", identifier: "second", runtime: "minecraft", image: IMAGE, tag: TAG, port, memory: MEMORY_MB } as Parameters<
          typeof servers.createServer
        >[1],
        OWNER,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
    expect(await ServerModel.countDocuments()).toBe(1);
  }, 60_000);

  it("sees a crash, and lets Docker bring the server back", async () => {
    await servers.sendConsoleCommand(serverId, "crash");

    const server = await until("the crash to be recorded", async () => {
      const current = await record();
      return current.crash?.count === 1 ? current : null;
    });
    expect(server.crash?.lastExitCode).toBe(1);
    expect(server.status).toBe("running");
    await until("Docker to restart the container", running);
    expect((await inspect()).RestartCount).toBeGreaterThan(0);
  }, 90_000);

  it("stops a server that keeps crashing, and says why", async () => {
    await until("the server to be up again", async () => (await log()).split("Done (0.1s)!").length > 2);
    await files.writeFile(serverId, "crash-on-start", "");
    await servers.sendConsoleCommand(serverId, "crash");

    const server = await until(
      "the crash loop to be stopped",
      async () => {
        const current = await record();
        return current.status === "error" ? current : null;
      },
      90_000,
    );
    expect(server.crash).toMatchObject({ count: 3, halted: true, lastExitCode: 1 });
    expect(server.containerStatus).toContain("3 times in a row");
    // Stopped for good: Docker does not start it again.
    await sleep(3_000);
    expect(await running()).toBe(false);
    // The container is kept, for its log.
    expect(await log()).toContain("Crashing on start, as asked");
  }, 150_000);

  it("starts it again when asked, in the container it kept", async () => {
    await files.deleteFile(serverId, "crash-on-start");

    const started = await servers.startServer(serverId, OWNER);

    expect(started.containerId).toBe(containerId);
    expect(await running()).toBe(true);
    const server = await record();
    expect(server.status).toBe("running");
    expect(server.crash).toBeUndefined();
  }, 90_000);

  it("takes a stop typed in the console as a wish to stay down", async () => {
    await until("the server to take console lines again", async () => {
      await servers.sendConsoleCommand(serverId, "say ready").catch(() => {});
      return (await log()).includes("[Server] ready");
    });
    // Its next start, as the real image's: a shell first, for 3 s, which
    // drops the stop signal (see the stand-in's start.sh).
    await files.writeFile(serverId, "slow-start", "3");
    await servers.sendConsoleCommand(serverId, "stop");

    // Well below the panel's stop timeout (70 s). The exit makes Docker
    // restart the container at once (unless-stopped), and the panel's stop
    // that follows must reach the new process once it handles SIGTERM, not
    // end only with Docker's kill at the timeout (#121).
    await until(
      "the server to be stored as stopped",
      async () => (await record()).status === "stopped",
      30_000,
    );
    await sleep(3_000);
    // Down for good: Docker's restart policy leaves it so.
    expect(await running()).toBe(false);
    expect((await record()).containerId).toBe(containerId);
  }, 120_000);

  it("stops a server right after its start, while a shell is still its first process", async () => {
    // slow-start is still there: the shell stays first for 3 s after the start.
    await servers.startServer(serverId, OWNER);
    const asked = Date.now();
    await servers.softStopServer(serverId, OWNER);

    // Well below the stop timeout: the stop reached the server once it
    // listened for it, and it saved; it did not end with Docker's kill (#121).
    expect(Date.now() - asked).toBeLessThan(30_000);
    expect((await log()).trimEnd().split("\n").at(-1)).toContain("Saving the world and stopping");
    expect((await record()).status).toBe("stopped");
    await sleep(3_000);
    expect(await running()).toBe(false);
    expect((await record()).containerId).toBe(containerId);
    await files.deleteFile(serverId, "slow-start");
  }, 120_000);

  it("backs up the stopped server and puts the backup back", async () => {
    const backup = await backups.createBackup(serverId, ["world", "config"], OWNER);
    expect(backup.status).toBe("completed");
    expect((await stat(backup.path)).size).toBeGreaterThan(0);
    expect(path.dirname(backup.path)).toBe(path.join(root, "backup", serverId));

    await files.writeFile(serverId, "world/level.dat", "broken");
    await backups.restoreBackup(String(backup._id), serverId);

    expect((await files.readFile(serverId, "world/level.dat")).content).toBe("level data");
  }, 120_000);

  it("takes a mod while the server is stopped", async () => {
    await addons.uploadMod(serverId, new File(["not really a jar"], "example-mod.jar"));

    expect((await addons.listMods(serverId)).map((mod) => mod.filename)).toContain("example-mod.jar");
  }, 60_000);

  it("starts the servers that are to start with the host, after the host has booted", async () => {
    await ServerModel.updateOne({ _id: serverId }, { $set: { startOnBoot: true } });
    const { startServersAfterHostBoot } = await import("@/lib/docker/boot-start");

    await startServersAfterHostBoot(30);

    expect((await record()).status).toBe("running");
    expect(await running()).toBe(true);
    await logSays("Done (0.1s)!");
  }, 120_000);

  it("backs up the running server in a process of its own, with saving switched off meanwhile", async () => {
    const started = await strategy.createBackupWithStrategy(serverId, ["world", "config"], OWNER);
    expect(started).toMatchObject({ status: "in_progress", strategy: "sync" });
    workerBackupId = String(started._id);

    const backup = await until(
      "the worker's backup to end",
      async () => {
        const current = await BackupModel.findById(workerBackupId).lean();
        return current && current.status !== "in_progress" ? current : null;
      },
      90_000,
    );
    expect(backup.errorMessage).toBeUndefined();
    expect(backup.status).toBe("completed");
    expect(backup.size).toBeGreaterThan(0);
    expect((await stat(backup.path)).size).toBe(backup.size);
    expect(path.dirname(backup.path)).toBe(path.join(root, "backup", serverId));

    // Saving was switched off and the world written out before the files
    // were read, and switched on again afterwards.
    await until(
      "saving to be switched on again",
      async () => (await BackupModel.findById(workerBackupId).lean())?.saveOffIssued === false,
    );
    const lines = await log();
    expect(count(lines, SAVING_OFF)).toBe(1);
    expect(lines.indexOf(SAVED)).toBeGreaterThan(lines.indexOf(SAVING_OFF));
    expect(lines.indexOf(SAVING_ON)).toBeGreaterThan(lines.indexOf(SAVED));
    expect(await running()).toBe(true);
  }, 150_000);

  it("hands a backup of the running server to the backup module, and takes the module's report only with its token", async () => {
    // A stand-in for the async-backups module. It takes the request the way
    // the module does and answers with a job id. The archive is the module's
    // own work and is not checked here: what is, is the panel's side of it.
    const requests: Record<string, unknown>[] = [];
    const backupModule = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        requests.push({ url: request.url, ...(JSON.parse(body) as Record<string, unknown>) });
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ jobId: "module-job-1" }));
      });
    });
    await new Promise<void>((resolve) => backupModule.listen(0, "127.0.0.1", resolve));
    const { port: modulePort } = backupModule.address() as net.AddressInfo;
    await InstalledModuleModel.collection.insertOne({
      moduleId: "async-backups",
      name: "Async backups",
      version: "0.0.0",
      type: "docker",
      status: "running",
      internalUrl: `http://127.0.0.1:${modulePort}`,
      config: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    try {
      const started = await strategy.createBackupWithStrategy(serverId, ["world"], OWNER);
      const backupId = String(started._id);

      expect(started).toMatchObject({ status: "in_progress", strategy: "async", jobId: "module-job-1" });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        url: "/api/backups/create",
        serverId,
        // The module is told the name of the server's folder, not a path.
        serverIdentifier: `${PROJECT_KEY}-${IDENTIFIER}`,
        components: ["world"],
        backupId,
      });
      // Saving stays off while the module works.
      const meanwhile = await log();
      expect(count(meanwhile, SAVING_OFF)).toBe(2);
      expect(count(meanwhile, SAVING_ON)).toBe(1);

      // What the module does when it is done: it has written an archive into
      // the backup directory and reports it, with the token it was handed.
      const token = new URL(String(requests[0].callbackUrl)).searchParams.get("token");
      const archive = path.join(root, "backup", serverId, "module-made.tar.gz");
      await mkdir(path.dirname(archive), { recursive: true });
      await writeFile(archive, "an archive the module made");
      const report = {
        backupId,
        jobId: "module-job-1",
        status: "completed" as const,
        filename: "module-made.tar.gz",
        size: 26,
        path: `/aethera/backups/${serverId}/module-made.tar.gz`,
      };

      await expect(strategy.completeAsyncBackup(report, "not-the-token")).rejects.toMatchObject({ statusCode: 401 });
      expect((await BackupModel.findById(backupId).lean())?.status).toBe("in_progress");
      expect(count(await log(), SAVING_ON)).toBe(1);

      const done = await strategy.completeAsyncBackup(report, token);

      expect(done).toMatchObject({ status: "completed", filename: "module-made.tar.gz", size: 26, path: archive });
      await until("saving to be switched on again", async () => count(await log(), SAVING_ON) === 2);
      // The token is spent: a second report is refused.
      await expect(strategy.completeAsyncBackup(report, token)).rejects.toMatchObject({ statusCode: 401 });
    } finally {
      await InstalledModuleModel.deleteMany({ moduleId: "async-backups" });
      await new Promise((resolve) => backupModule.close(resolve));
    }
  }, 120_000);

  it("stops the server and keeps its container", async () => {
    await servers.softStopServer(serverId, OWNER);

    expect((await record()).status).toBe("stopped");
    expect(await running()).toBe(false);
    // The server was told to stop, and could save first.
    expect(await log()).toContain("Saving the world and stopping");
  }, 120_000);

  it("puts the backup of the running server back, in a process of its own", async () => {
    await files.writeFile(serverId, "world/level.dat", "broken again");

    const job = await strategy.restoreBackupViaWorker(workerBackupId, serverId, ["world"], OWNER);

    const finished = await until(
      "the restore to end",
      async () => {
        const current = await AsyncJobModel.findById(job._id).lean();
        return current && (current.status === "done" || current.status === "error") ? current : null;
      },
      90_000,
    );
    expect(finished.error).toBeUndefined();
    expect(finished.status).toBe("done");
    expect((await files.readFile(serverId, "world/level.dat")).content).toBe("level data");
    // What was not in the backup is left alone.
    expect((await files.readFile(serverId, "notes.txt")).content).toBe("written by the panel");
  }, 120_000);

  it("stops the server and removes its container", async () => {
    await startAndWait();
    await servers.stopServer(serverId, OWNER);

    const server = await record();
    expect(server.status).toBe("stopped");
    expect(server.containerId).toBeUndefined();
    await expect(inspect()).rejects.toMatchObject({ statusCode: 404 });
    // The folder stays.
    expect((await files.readFile(serverId, "notes.txt")).content).toBe("written by the panel");
  }, 120_000);

  it("deletes a server together with the container it still has", async () => {
    await startAndWait();
    await servers.softStopServer(serverId, OWNER);

    await servers.deleteServer(serverId, OWNER);

    expect(await ServerModel.countDocuments()).toBe(0);
    await expect(inspect()).rejects.toMatchObject({ statusCode: 404 });
  }, 120_000);
});
