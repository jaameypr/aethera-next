import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { execFileSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";

// Server hardening on the panel's own machine, with the real image
// itzg/minecraft-server, end to end through the panel's services against a
// real Docker. It downloads the image, Minecraft and a plugin, and starts one
// server at a time at 512 MB. Not part of the normal run: it makes containers
// named aethera-mc-hardening-…, so run it against a Docker of its own, where
// that Docker runs (the server folders it makes are mounted into the
// containers), as root: a privileged Node container with docker.io (see
// single-vm.docker.test.ts), or a Node container beside a docker:dind one
// that share the data folder's volume at the same path and the daemon's
// socket at /var/run/docker.sock (the panel's Docker client takes no
// DOCKER_HOST), with NODES_TEST_LOCAL_DOCKER_ADDRESS the dind's address:
//
//   AETHERA_DATA_ROOT=/srv/aethera NODES_TEST_LOCAL_ITZG=1 npx vitest run src/__tests__/host/hardening-local.docker.test.ts
//
// A server made while the panel did not harden keeps its container when
// stopped, and its files are then made root's. With AETHERA_SERVER_HARDENING
// on (read at each start, as the panel reads it after `up -d`), a server with
// ENABLE_AUTOPAUSE is refused with the fix; the old server starts hardened in
// a new container with its world; a new Paper server with a plugin starts,
// makes its world and stops, hardened.

const ENABLED = process.env.NODES_TEST_LOCAL_ITZG === "1";
/** Where the Docker's published ports are reached (its machine; 127.0.0.1 when it is this one). */
const DOCKER_ADDRESS = process.env.NODES_TEST_LOCAL_DOCKER_ADDRESS ?? "127.0.0.1";
const PROJECT = "hardening";
const OWNER = new mongoose.Types.ObjectId().toString();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await sleep(1_000);
  }
}

/** A Minecraft client's status request (handshake, next state 1, then the request): the server's answer. */
function pingMinecraft(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, DOCKER_ADDRESS);
    let answer = "";
    const done = () => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(5_000, done);
    socket.on("connect", () => socket.write(Buffer.from([7, 0, 0, 1, 0x78, 0x63, 0xdd, 1, 1, 0])));
    socket.on("data", (chunk) => {
      answer += chunk.toString("latin1");
      if (answer.includes("}")) done();
    });
    socket.on("error", done);
  });
}

const note = (line: string) => console.log(`[hardening-local] ${line}`);

describe.skipIf(!ENABLED)("server hardening on the panel's machine, with the real Minecraft image", () => {
  let servers: typeof import("@/lib/services/server.service");
  let hosts: typeof import("@/lib/hosts");
  let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
  let docker: Awaited<ReturnType<typeof import("@/lib/docker/orchestrator").getDockerClient>>;
  let mongo: MongoMemoryServer;
  let root: string;

  const record = async (id: string) => (await ServerModel.findById(id).lean())!;
  const folder = (identifier: string) => path.join(root, "run", `${PROJECT}-${identifier}`);

  async function rightsOf(containerId: string) {
    const info = await docker.getContainer(containerId).inspect();
    return {
      // Docker may give them back as CAP_…
      capDrop: ((info.HostConfig.CapDrop ?? []) as string[]).map((c) => c.replace(/^CAP_/, "")),
      capAdd: ((info.HostConfig.CapAdd ?? []) as string[]).map((c) => c.replace(/^CAP_/, "")),
      securityOpt: info.HostConfig.SecurityOpt ?? [],
      hardenedLabel: info.Config.Labels?.["aethera.hardened"],
    };
  }

  async function waitDone(id: string, after = 0): Promise<string> {
    let log = "";
    await until(
      "Minecraft is up",
      async () => {
        const lines = await servers.fetchLogs(id, 400).catch(() => []);
        log = lines.map((l) => l.message).join("\n");
        return lines.filter((l) => l.message.includes("Done (")).length > after;
      },
      12 * 60_000,
    );
    return log;
  }

  async function mcServer(identifier: string, port: number, extra: Record<string, unknown> = {}) {
    const made = await servers.createServer(
      PROJECT,
      {
        name: identifier,
        identifier,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "java21",
        port,
        memory: 512,
        version: "1.21.4",
        ...extra,
      },
      OWNER,
    );
    return made._id.toString();
  }

  async function removeTestContainers() {
    const left: { Id: string }[] = await docker.listContainers({
      all: true,
      filters: JSON.stringify({ label: [`aethera.project=${PROJECT}`] }),
    });
    for (const container of left) await docker.getContainer(container.Id).remove({ force: true }).catch(() => {});
  }

  beforeAll(async () => {
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    root = await mkdtemp(path.join(process.env.AETHERA_DATA_ROOT ?? os.tmpdir(), "aethera-hardening-"));
    process.env.AETHERA_DATA_DIR = path.join(root, "run");
    process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
    process.env.AETHERA_WORLD_UPLOAD_DIR = path.join(root, "upload");
    // As an installation from before: its .env does not name it.
    delete process.env.AETHERA_SERVER_HARDENING;

    servers = await import("@/lib/services/server.service");
    hosts = await import("@/lib/hosts");
    ServerModel = (await import("@/lib/db/models/server")).ServerModel;
    docker = await (await import("@/lib/docker/orchestrator")).getDockerClient();
    await (await import("@/lib/db/connection")).connectDB();
    const { ProjectModel } = await import("@/lib/db/models/project");
    await ProjectModel.create({ name: "Hardening", key: PROJECT, owner: OWNER, members: [] });
    await removeTestContainers();
    await (await import("@/lib/docker/event-listener")).startEventListener();
  }, 300_000);

  afterAll(async () => {
    await removeTestContainers();
    // The image this test pulled.
    await docker.getImage("itzg/minecraft-server:java21").remove({ force: true }).catch(() => {});
    await mongoose.disconnect();
    await mongo?.stop();
    await rm(root, { recursive: true, force: true });
    delete process.env.AETHERA_SERVER_HARDENING;
  }, 300_000);

  let oldId = "";
  let pausedId = "";
  let regionsBefore: string[] = [];

  it("runs a server unhardened while the setting is unset, and keeps its container when it stops", async () => {
    oldId = await mcServer("old", 25580);
    await servers.startServer(oldId, OWNER);
    const started = await waitDone(oldId);
    note(`unhardened start: ${started.split("\n").find((l) => l.includes("Done (")) ?? ""}`);
    const container = (await record(oldId)).containerId!;
    expect(await rightsOf(container)).toEqual({ capDrop: [], capAdd: [], securityOpt: [], hardenedLabel: undefined });
    await servers.softStopServer(oldId, OWNER);
    expect((await record(oldId)).containerId).toBe(container);
    // The world it made, saved by the stop.
    regionsBefore = await readdir(path.join(folder("old"), "world", "region"));
    expect(regionsBefore.some((f) => f.endsWith(".mca"))).toBe(true);
    await writeFile(path.join(folder("old"), "world", "aethera-marker"), "before");
    // Files of a server from before 1.3.0 may be root's.
    execFileSync("chown", ["-R", "0:0", folder("old")]);
    expect((await stat(path.join(folder("old"), "world", "level.dat"))).uid).toBe(0);

    // Autopause works without hardening: such a server is taken.
    pausedId = await mcServer("paused", 25581, { env: { ENABLE_AUTOPAUSE: "TRUE" } });
  }, 20 * 60_000);

  it("with the setting on, refuses a server with ENABLE_AUTOPAUSE with the fix, and its page says why", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const refused = await servers.startServer(pausedId, OWNER).then(
      () => null,
      (err: { statusCode?: number; code?: string; message: string }) => err,
    );
    note(`start of the autopause server: ${refused?.statusCode} ${refused?.code}: ${refused?.message}`);
    expect(refused).toMatchObject({ statusCode: 409, code: "AUTOPAUSE_HARDENED" });
    expect(refused?.message).toMatch(/remove ENABLE_AUTOPAUSE/);
    expect((await record(pausedId)).status).toBe("stopped");
    expect((await servers.getServerStatus(pausedId)).autopauseRefused).toBe(true);
    await expect(mcServer("paused2", 25582, { env: { ENABLE_AUTOPAUSE: "yes" } })).rejects.toMatchObject({
      statusCode: 409,
      code: "AUTOPAUSE_HARDENED",
    });
    // The host itself refuses it too, before it makes anything.
    const direct = await hosts
      .getLocalHost()
      .containers.deploy(
        { id: new mongoose.Types.ObjectId().toString(), projectKey: PROJECT, identifier: "direct" },
        { preset: "minecraft", image: "itzg/minecraft-server", tag: "java21", env: { EULA: "TRUE", ENABLE_AUTOPAUSE: "on" } },
      )
      .then(
        () => null,
        (err: Error) => err.message,
      );
    note(`host's own refusal: ${direct}`);
    expect(direct).toMatch(/ENABLE_AUTOPAUSE/);
    expect(await stat(folder("direct")).then(() => true, () => false)).toBe(false);
    await servers.deleteServer(pausedId, OWNER);
  }, 120_000);

  it("starts the server from before hardened, in a new container, with its world (files root's, then the server user's)", async () => {
    const kept = (await record(oldId)).containerId;
    await servers.startServer(oldId, OWNER);
    const started = await waitDone(oldId);
    note(`hardened start of the old server: ${started.split("\n").find((l) => l.includes("Done (")) ?? ""}`);
    const container = (await record(oldId)).containerId!;
    expect(container).not.toBe(kept);
    expect(await rightsOf(container)).toEqual({
      capDrop: ["ALL"],
      capAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"],
      securityOpt: ["no-new-privileges"],
      hardenedLabel: "true",
    });
    const ping = await pingMinecraft(25580);
    note(`ping: ${ping.slice(ping.indexOf("{"), ping.indexOf("{") + 80)}`);
    expect(ping).toContain('"name":"1.21.4"');
    expect(await readFile(path.join(folder("old"), "world", "aethera-marker"), "utf8")).toBe("before");
    const regions = await readdir(path.join(folder("old"), "world", "region"));
    for (const region of regionsBefore) expect(regions).toContain(region);
    expect((await stat(path.join(folder("old"), "world", "level.dat"))).uid).toBe(1000);

    // From files the server user owns: the same container again, up again.
    await servers.softStopServer(oldId, OWNER);
    await servers.startServer(oldId, OWNER);
    await waitDone(oldId);
    expect((await record(oldId)).containerId).toBe(container);
    await servers.stopServer(oldId, OWNER);
    expect((await record(oldId)).status).toBe("stopped");
    await servers.deleteServer(oldId, OWNER);
  }, 30 * 60_000);

  it("runs a new Paper server with a plugin hardened: start, world, stop", async () => {
    const id = await mcServer("paper", 25583, { serverType: "paper", env: { MODRINTH_PROJECTS: "chunky" } });
    await servers.startServer(id, OWNER);
    const started = await waitDone(id);
    note(`paper: ${started.split("\n").find((l) => /Chunky/.test(l)) ?? "(no Chunky line)"}`);
    note(`paper: ${started.split("\n").find((l) => l.includes("Done (")) ?? ""}`);
    const container = (await record(id)).containerId!;
    expect(await rightsOf(container)).toMatchObject({
      capDrop: ["ALL"],
      securityOpt: ["no-new-privileges"],
      hardenedLabel: "true",
    });
    expect(started).toMatch(/Enabling Chunky/);
    expect(await pingMinecraft(25583)).toContain("1.21.4");
    expect((await readdir(path.join(folder("paper"), "plugins"))).some((f) => /chunky.*\.jar/i.test(f))).toBe(true);
    await servers.stopServer(id, OWNER);
    expect((await record(id)).status).toBe("stopped");
    // The world it made, saved by the stop.
    expect(await readdir(path.join(folder("paper"), "world"))).toContain("level.dat");
    expect((await readdir(path.join(folder("paper"), "world", "region"))).some((f) => f.endsWith(".mca"))).toBe(true);
    await servers.deleteServer(id, OWNER);
  }, 30 * 60_000);
});
