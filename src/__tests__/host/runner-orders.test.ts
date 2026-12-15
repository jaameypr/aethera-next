import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// The orders of stage 3 as the runner carries them out: on the node's own
// host behind the guard, against a stand-in for Docker. What a runner must
// refuse, whoever signed the order: a container with more rights than a
// server's, a mount other than the server's folder, a container that is not
// a server's.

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

vi.mock("@pruefertit/docker-orchestrator", () => pkg);
vi.mock("@/lib/docker/orchestrator", () => ({ CONTAINER_PREFIX_MC: "aethera-mc-" }));

import { createLocalHost } from "@/host/local";
import { guardHost } from "@/host/guard";
import { generateKeyPair } from "@/host/protocol/keys";
import { HostError } from "@/host/errors";
import { parseAnswer, signOrder } from "@/host/protocol/messages";
import { OrderHandler } from "@/host/runner/orders";
import { finiteMetrics, fitLog } from "@/host/runner/handlers";
import { parseGivenEnv, parseInspection, parseMetrics } from "@/host/protocol/results";
import { StateStore, saveState, type RunnerState } from "@/host/runner/state";

const NODE = "65f0000000000000000000a1";
const SESSION = "session-1";
const SERVER = { id: "65f000000000000000000001", projectKey: "proj", identifier: "mc" };
const CID = "c".repeat(64);
const OTHER_CID = "d".repeat(64);
const panel = generateKeyPair();

let dir: string;
let nextId = 1;

function setup() {
  const container = {
    inspect: vi.fn(async () => ({
      State: { Running: true, ExitCode: 0, OOMKilled: false, Status: "running" },
      Config: { Labels: { "aethera.type": "minecraft", "aethera.project": "proj", "aethera.identifier": "mc" } },
    })),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    logs: vi.fn(),
  };
  const foreign = {
    ...container,
    inspect: vi.fn(async () => ({
      State: { Running: true, ExitCode: 0, OOMKilled: false, Status: "running" },
      Config: { Labels: { "com.example": "owner's own" } },
    })),
    stop: vi.fn(),
  };
  const docker = {
    getContainer: vi.fn((id: string) => (id === OTHER_CID ? foreign : container)),
    getImage: vi.fn(() => ({ inspect: vi.fn(async () => ({ Config: { Env: ["PATH=/usr/bin"] } })) })),
    listContainers: vi.fn(),
    ping: vi.fn().mockResolvedValue("OK"),
  };
  const orchestrator = {
    deploy: vi.fn().mockResolvedValue({ containerId: CID, status: "running", name: "x", ports: [] }),
    destroy: vi.fn().mockResolvedValue(undefined),
    attach: { send: vi.fn().mockResolvedValue(undefined) },
  };
  const storage = {
    getDataDir: vi.fn(() => "/srv/aethera/data"),
    getBackupDir: vi.fn(() => "/srv/aethera/backups"),
    getUploadDir: vi.fn(() => "/srv/aethera/uploads"),
    getServerDataPath: vi.fn((p: string, i: string) => `/srv/aethera/data/${p}-${i}`),
    resolveServerDataPath: vi.fn(async (p: string, i: string) => `/srv/aethera/data/${p}-${i}`),
    ensureServerDir: vi.fn().mockResolvedValue(undefined),
    deleteServerDir: vi.fn().mockResolvedValue(undefined),
    getServerDirSize: vi.fn().mockResolvedValue(4096),
  };
  const local = createLocalHost({
      docker: {
        getDockerClient: vi.fn(async () => docker) as never,
        getOrchestrator: vi.fn(async () => orchestrator) as never,
      },
      storage,
      portProbe: { image: async () => null },
    });
  const host = guardHost(local);
  return { host, local, docker, container, foreign, orchestrator };
}

async function handler(host: ReturnType<typeof setup>["host"]) {
  const state: RunnerState = {
    nodeId: NODE,
    nodeName: "n",
    panelUrl: "https://panel.test",
    panelPublicKey: panel.publicKey,
    panelId: "x",
    highestGeneration: 1,
    enrolledAt: new Date().toISOString(),
  };
  await saveState(dir, state);
  return new OrderHandler({
    nodeId: NODE,
    panelPublicKey: panel.publicKey,
    store: new StateStore(dir, state),
    ownSession: (id) => id === SESSION,
    host,
  });
}

/** `more`: what a panel of this version says besides (that it takes the detail of a refusal). */
function order(type: string, args: unknown, id = nextId++, more: { detail?: true } = {}) {
  return signOrder(panel.privateKeyPem, {
    id,
    type,
    args,
    nodeId: NODE,
    generation: 1,
    issuedAt: Date.now(),
    session: SESSION,
    ...more,
  });
}

beforeEach(async () => {
  for (const fn of Object.values(pkg)) fn.mockReset();
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-orders-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("a container order", () => {
  it.each([
    ["privileged mode", { privileged: true }],
    ["the host's network", { networkMode: "host" }],
    ["a mount of its own", { mounts: [{ type: "bind", source: "/", target: "/host" }] }],
    ["Docker's host settings", { hostConfig: { Privileged: true } }],
    ["a volume", { volumes: { "/": {} } }],
    ["a device", { devices: ["/dev/sda"] }],
    ["added capabilities", { capAdd: ["SYS_ADMIN"] }],
  ])("asking for %s is refused before Docker is asked", async (_what, extra) => {
    const { host, orchestrator } = setup();
    const answer = await (await handler(host)).handle(
      order("containers.deploy", { server: SERVER, spec: { preset: "minecraft", image: "itzg/minecraft-server", ...extra } }),
    );
    expect(answer).toMatchObject({ ok: false, error: { code: "REFUSED" } });
    expect(orchestrator.deploy).not.toHaveBeenCalled();
  });

  it("naming a path instead of a server is refused", async () => {
    const { host, orchestrator } = setup();
    const h = await handler(host);
    for (const server of [
      { ...SERVER, identifier: "../../etc" },
      { ...SERVER, projectKey: "/" },
      { ...SERVER, identifier: "mc/../../x" },
    ]) {
      const answer = await h.handle(order("containers.deploy", { server, spec: { preset: "minecraft" } }));
      expect(answer).toMatchObject({ ok: false, error: { code: "INVALID_SERVER_REF" } });
    }
    expect(orchestrator.deploy).not.toHaveBeenCalled();
  });

  it("makes a container with the server's folder as its only mount, its labels, never privileged, never on the host's network", async () => {
    const { host, orchestrator } = setup();
    const answer = await (await handler(host)).handle(
      order("containers.deploy", {
        server: SERVER,
        spec: { preset: "minecraft", image: "itzg/minecraft-server", tag: "java21", env: { EULA: "TRUE", CF_API_KEY: "k" } },
      }),
    );
    expect(answer).toEqual({ orderId: expect.any(Number), ok: true, result: { containerId: CID, status: "running" } });
    const config = orchestrator.deploy.mock.calls[0][0];
    expect(config.mounts).toEqual([{ type: "bind", source: "/srv/aethera/data/proj-mc", target: "/data", readOnly: false }]);
    expect(config.labels).toMatchObject({ "aethera.type": "minecraft", "aethera.project": "proj", "aethera.identifier": "mc" });
    expect(config).not.toHaveProperty("privileged");
    expect(config).not.toHaveProperty("networkMode");
    expect(config.env).toEqual({ EULA: "TRUE", CF_API_KEY: "k" });
  });

  it("answers an inspect with Aethera's labels only, as the panel takes it", async () => {
    const { host, container } = setup();
    container.inspect.mockResolvedValue({
      State: { Running: true, ExitCode: 0, OOMKilled: false, Status: "running" },
      Config: {
        Labels: {
          "aethera.type": "minecraft",
          "aethera.project": "proj",
          "aethera.identifier": "mc",
          maintainer: "someone",
          "org.opencontainers.image.version": "3.20",
        },
      },
    } as never);
    const answer = await (await handler(host)).handle(order("containers.inspect", { containerId: CID }));
    expect(answer).toMatchObject({ ok: true });
    const result = (answer as { result: unknown }).result;
    expect(parseInspection(result)?.labels).toEqual({
      "aethera.type": "minecraft",
      "aethera.project": "proj",
      "aethera.identifier": "mc",
    });
  });

  it("answers the env a server's container was given, as the panel takes it, and none of another's", async () => {
    const { host, container, foreign } = setup();
    container.inspect.mockResolvedValue({
      State: { Running: true, ExitCode: 0, OOMKilled: false, Status: "running" },
      Image: "sha256:abc",
      Config: {
        Labels: { "aethera.type": "minecraft", "aethera.project": "proj", "aethera.identifier": "mc" },
        Env: ["PATH=/usr/bin", "EULA=TRUE", "LD_PRELOAD=/data/x.so"],
      },
    } as never);
    foreign.inspect.mockResolvedValue({
      State: { Running: true, ExitCode: 0, OOMKilled: false, Status: "running" },
      Image: "sha256:abc",
      Config: { Labels: { "com.example": "owner's own" }, Env: ["SECRET=x"] },
    } as never);
    const h = await handler(host);

    const answer = await h.handle(order("containers.givenEnv", { containerId: CID }));
    expect(answer).toMatchObject({ ok: true });
    expect(parseGivenEnv((answer as { result: unknown }).result)).toEqual(["EULA=TRUE", "LD_PRELOAD=/data/x.so"]);
    expect(await h.handle(order("containers.givenEnv", { containerId: OTHER_CID }))).toMatchObject({ ok: true, result: null });
  });

  it("sends Docker's first metrics sample, which has no CPU figure yet, as one the panel takes", () => {
    const first = {
      time: Date.now(),
      cpu: { percent: Number.NaN, cores: 12 },
      memory: { usedBytes: 356352, limitBytes: Number.POSITIVE_INFINITY, percent: Number.NaN },
    };
    // As it goes over the wire.
    const sent = JSON.parse(JSON.stringify(finiteMetrics(first)));
    expect(parseMetrics(sent)).toMatchObject({ cpu: { percent: 0, cores: 12 }, memory: { usedBytes: 356352, percent: 0 } });
    expect(() => parseMetrics(JSON.parse(JSON.stringify(first)))).toThrow();
  });

  it("with an argument more or one missing is refused", async () => {
    const { host, container } = setup();
    const h = await handler(host);
    expect(await h.handle(order("containers.start", { containerId: CID, force: true }))).toMatchObject({
      ok: false,
      error: { code: "REFUSED" },
    });
    expect(await h.handle(order("containers.stop", { containerId: CID }))).toMatchObject({
      ok: false,
      error: { code: "REFUSED" },
    });
    expect(container.stop).not.toHaveBeenCalled();
  });

  it("on a container that is not a server's is refused", async () => {
    const { host, foreign } = setup();
    const h = await handler(host);
    for (const [type, extra] of [
      ["containers.stop", { timeoutSeconds: 10 }],
      ["containers.start", {}],
      ["containers.remove", { how: { mode: "force" } }],
      ["containers.sendLine", { line: "op someone" }],
      ["containers.tailLogs", { lines: 10 }],
    ] as const) {
      expect(await h.handle(order(type, { containerId: OTHER_CID, ...extra }))).toMatchObject({
        ok: false,
        error: { code: "REFUSED" },
      });
    }
    expect(await h.handle(order("containers.inspect", { containerId: OTHER_CID }))).toMatchObject({ ok: true, result: null });
    expect(foreign.stop).not.toHaveBeenCalled();
    expect(foreign.remove).not.toHaveBeenCalled();
  });

  it("says that a container is gone in the code the panel reads", async () => {
    const { host, container } = setup();
    container.inspect.mockRejectedValueOnce(Object.assign(new Error("(HTTP code 404) no such container"), { statusCode: 404 }));
    const answer = await (await handler(host)).handle(order("containers.start", { containerId: CID }));
    expect(answer).toMatchObject({ ok: false, error: { code: "CONTAINER_NOT_FOUND" } });
  });

  it("leaves the node's paths out of a failure", async () => {
    const { host, orchestrator } = setup();
    orchestrator.deploy.mockRejectedValueOnce(new Error("mkdir /srv/aethera/data/proj-mc: permission denied"));
    const answer = await (await handler(host)).handle(order("containers.deploy", { server: SERVER, spec: { preset: "minecraft" } }));
    expect(answer?.ok).toBe(false);
    expect(answer?.error?.message).not.toContain("/srv/aethera");
  });

  it("is carried out once when it comes again while it runs, and both get its answer", async () => {
    const { host, orchestrator } = setup();
    let release!: () => void;
    orchestrator.deploy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ containerId: CID, status: "running" });
        }),
    );
    const h = await handler(host);
    const envelope = order("containers.deploy", { server: SERVER, spec: { preset: "minecraft" } });
    const first = h.handle(envelope);
    // Not a fixed time: on a slow machine the order is not under way yet after it.
    await vi.waitFor(() => expect(orchestrator.deploy).toHaveBeenCalled(), { timeout: 5_000 });
    const second = h.handle(envelope);
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ ok: true, result: { containerId: CID } });
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
  });
});

describe("a log the panel asks for", () => {
  it("is cut from its oldest lines to what an answer may hold", () => {
    const line = { stream: "stdout" as const, timestamp: null, message: "x".repeat(1000) };
    const lines = Array.from({ length: 100 }, (_, i) => ({ ...line, message: `${i}${line.message}` }));
    const fitted = fitLog(lines, 20_000);
    expect(fitted.length).toBeGreaterThan(10);
    expect(fitted.length).toBeLessThan(25);
    expect(fitted.at(-1)).toEqual(lines.at(-1));
    expect(fitLog(lines)).toHaveLength(100);
  });
});

describe("the answers a runner keeps for an order that comes again", () => {
  const big = (n: number) =>
    Array.from({ length: 8 }, (_, i) => ({ stream: "stdout" as const, message: `${n}-${i}${"x".repeat(120_000)}`, timestamp: null }));

  it("hold at most about 16 MiB, however many large answers there were", async () => {
    const { host } = setup();
    let calls = 0;
    host.containers.tailLogs = async () => big(calls++);
    const h = await handler(host);
    for (let id = 1; id <= 40; id++) {
      const answer = await h.handle(order("containers.tailLogs", { containerId: CID, lines: 8 }, id));
      expect(answer).toMatchObject({ ok: true });
    }
    expect(h.rememberedBytes()).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it("carry out a read again whose large answer was not kept, and give a small one as it was", async () => {
    const { host } = setup();
    let calls = 0;
    host.containers.tailLogs = async () => big(calls++);
    const h = await handler(host);
    const first = order("containers.tailLogs", { containerId: CID, lines: 8 }, 1);
    const once = (await h.handle(first)) as { result: { message: string }[] };
    const again = (await h.handle(first)) as { ok: boolean; result: { message: string }[] };
    expect(again.ok).toBe(true);
    expect(calls).toBe(2);
    expect(again.result[0].message).not.toBe(once.result[0].message);

    const version = order("node.version", {}, 2);
    const v1 = await h.handle(version);
    expect(await h.handle(version)).toEqual(v1);
  });

  it("say so instead of sending an answer larger than the panel takes for that order", async () => {
    const { host } = setup();
    host.containers.list = async () =>
      Array.from({ length: 2000 }, (_, i) => ({
        id: `${i}`.padStart(64, "a"),
        name: `aethera-mc-p-${i}`,
        image: "itzg/minecraft-server:java21",
        state: "running",
        status: "Up",
        labels: { "aethera.type": "minecraft", "aethera.note": "y".repeat(1000) },
        ports: [],
      })) as never;
    const answer = await (await handler(host)).handle(order("containers.list", {}, 1));
    expect(answer).toMatchObject({ ok: false, error: { code: "TOO_LARGE" } });
  });
});

describe("what a refusal names besides its code", () => {
  const room = { unit: "bytes" as const, needed: 5_000_000_000, free: 1_000_000, promised: 2_000 };
  const full = () =>
    new HostError("REFUSED", "Not enough free space in the backup folder for this archive", {
      reason: "NO_DISK_ROOM",
      limit: 4096,
      room,
    });
  const refusing = async (err: unknown) => {
    const { host } = setup();
    host.backups.size = async () => {
      throw err;
    };
    return handler(host);
  };
  const size = (more?: { detail?: true }) => order("backups.size", { location: "imports/a.tar.gz" }, nextId++, more);

  it("is answered to a panel that takes it, as that panel reads it", async () => {
    const answer = await (await refusing(full())).handle(size({ detail: true }));
    expect(answer).toEqual({
      orderId: expect.any(Number),
      ok: false,
      error: {
        code: "REFUSED",
        message: "Not enough free space in the backup folder for this archive",
        reason: "NO_DISK_ROOM",
        limit: 4096,
        room,
      },
    });
    expect(parseAnswer(JSON.parse(JSON.stringify(answer)))).toEqual(answer);
  });

  it("is kept from a panel that does not ask for it, which would not take the answer", async () => {
    const answer = await (await refusing(full())).handle(size());
    expect(answer).toEqual({
      orderId: expect.any(Number),
      ok: false,
      error: { code: "REFUSED", message: "Not enough free space in the backup folder for this archive" },
    });
  });

  it("is only what the panel takes: no reason that is no name, no limit that is no size", async () => {
    const odd = Object.assign(new Error("x"), { reason: "no name", limit: Number.NaN, room: { free: 1 } });
    const answer = await (await refusing(odd)).handle(size({ detail: true }));
    expect((answer as { error: object }).error).toEqual({ code: "HOST_MESSAGE", message: "x" });
  });

  it("names a file that is none for the page, also without a code of the host's", async () => {
    const link = Object.assign(new Error("Not a plain file"), { reason: "NOT_A_PLAIN_FILE" });
    const answer = await (await refusing(link)).handle(size({ detail: true }));
    expect((answer as { error: object }).error).toEqual({
      code: "HOST_MESSAGE",
      message: "Not a plain file",
      reason: "NOT_A_PLAIN_FILE",
    });
  });
});

describe("the routing orders", () => {
  const wish = { domain: null, routes: [] };
  const OFF = { router: "off" as const, current: true, startedAt: null, detail: null, routes: [], networks: 0 };

  it("refuse an argument they do not take, before the host is asked", async () => {
    const { host } = setup();
    const h = await handler(host);
    expect(await h.handle(order("routing.apply", { wish, x: 1 }))).toMatchObject({
      ok: false,
      error: { code: "REFUSED", message: 'This order does not take "x"' },
    });
    expect(await h.handle(order("routing.status", { x: 1 }))).toMatchObject({ ok: false, error: { code: "REFUSED" } });
    expect(await h.handle(order("routing.restartRouter", { x: 1 }))).toMatchObject({ ok: false, error: { code: "REFUSED" } });
  });

  it("answer a repeated status again, as a read", async () => {
    const { host, local } = setup();
    const status = vi.spyOn(local.routing, "status").mockResolvedValue(OFF);
    const h = await handler(host);
    const same = order("routing.status", {}, 500);
    const first = await h.handle(same);
    expect(first).toMatchObject({ ok: true, result: OFF });
    // Answered again, not refused as an order already taken: with the answer
    // kept the first time (a small one), so the host was asked once.
    expect(await h.handle(same)).toEqual(first);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("have the guard refuse a wish with a backend", async () => {
    const { host } = setup();
    const answer = await (await handler(host)).handle(
      order("routing.apply", {
        wish: { domain: "play.example.com", routes: [{ name: "a", server: SERVER, backend: "x:1" }] },
      }),
    );
    expect(answer).toMatchObject({ ok: false, error: { code: "REFUSED" } });
  });
});

describe("the firewall's order", () => {
  const STATE = { on: true, ports: [{ port: 25565, proto: "tcp" as const }], sshPorts: [22], appliedAt: "2026-12-13T10:00:00Z", error: null };

  it("takes firewall.status without arguments, and answers it again when it comes again", async () => {
    const { host, local } = setup();
    const status = vi.spyOn(local.firewall, "status").mockResolvedValue(STATE);
    const h = await handler(host);
    expect(await h.handle(order("firewall.status", { x: 1 }))).toMatchObject({
      ok: false,
      error: { code: "REFUSED", message: 'This order does not take "x"' },
    });
    expect(status).not.toHaveBeenCalled();

    const same = order("firewall.status", {}, 600);
    const first = await h.handle(same);
    expect(first).toMatchObject({ ok: true, result: STATE });
    // A read: answered again, with the answer kept the first time.
    expect(await h.handle(same)).toEqual(first);
    expect(status).toHaveBeenCalledTimes(1);
  });
});
