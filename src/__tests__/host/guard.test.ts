import { describe, it, expect, vi, beforeEach } from "vitest";
import { guardHost } from "@/host/guard";
import { ADDON_MAX_BYTES } from "@/host/limits";
import { isContainerNotFound } from "@/host/errors";
import type { Host } from "@/host/types";

// Once a runner takes orders over the network, the host checks every
// argument itself before it acts: container calls only on a server's
// container, a preset from a fixed list, backup locations and staged names
// only in their folder and of their kind, and every length and count capped.

const SERVER = { id: "65f0000000000000000000a1", projectKey: "proj", identifier: "smp" };
const CONTAINER = "a".repeat(64);
const SERVER_LABELS = { "aethera.type": "minecraft", "aethera.project": "proj", "aethera.identifier": "smp" };

let labels: Record<string, string> | null;
let inner: Host;

function fakeHost(): Host {
  const fn = () => vi.fn(async () => undefined as never);
  return {
    id: "local",
    containers: {
      deploy: vi.fn(async () => ({ containerId: CONTAINER, status: "running" })),
      inspect: vi.fn(async () => (labels ? { state: null, labels } : null)),
      givenEnv: vi.fn(async () => (labels ? ["EULA=TRUE"] : null)),
      start: fn(),
      stop: fn(),
      remove: fn(),
      list: vi.fn(async () => []),
      listRunningServers: vi.fn(async () => []),
      pullImage: fn(),
      sendLine: fn(),
      tailLogs: vi.fn(async () => []),
      followLogs: vi.fn(async () => ({ stop() {} })),
      metrics: fn(),
      followMetrics: vi.fn(async () => ({ stop() {} })),
      watchEvents: vi.fn(async () => ({ stop() {} })),
    },
    ports: { check: vi.fn(async () => ({ status: "free" as const })) },
    serverDir: { ensure: fn(), size: vi.fn(async () => 0), remove: fn(), locate: fn() },
    files: {
      tree: vi.fn(async () => []),
      read: fn(),
      write: fn(),
      remove: fn(),
      upload: fn(),
      uploadStream: fn(),
      move: fn(),
      download: fn(),
      downloadZip: fn(),
    },
    textFiles: { read: fn(), write: fn(), create: fn(), find: fn() },
    addons: { list: vi.fn(async () => []), upload: fn(), uploadStream: fn(), remove: fn(), setEnabled: fn() },
    backups: {
      create: fn(),
      restore: fn(),
      remove: fn(),
      analyse: fn(),
      size: vi.fn(async () => 1),
      read: vi.fn(async () => new Uint8Array(1)),
      open: fn(),
      receive: fn(),
      importArchive: fn(),
      stageStream: fn(),
      stagedDownloads: vi.fn(async () => []),
      removeStaged: fn(),
      sweepStaged: vi.fn(async () => 0),
      runJob: fn(),
    },
    transfer: {
      markServer: fn(),
      unmarkServer: fn(),
      listServer: fn(),
      sendServer: fn(),
      receiveServer: fn(),
      listReceived: fn(),
      placeReceived: fn(),
      withdrawPlaced: fn(),
      discardReceived: fn(),
      setAside: fn(),
      restoreAside: fn(),
      asideSize: fn(),
      removeAside: fn(),
      checksumArchive: fn(),
    },
    routing: {
      apply: vi.fn(async (wish) => ({
        router: wish.domain ? ("running" as const) : ("off" as const),
        current: true,
        startedAt: 1,
        detail: null,
        routes: [],
        networks: 0,
      })),
      status: vi.fn(async () => ({ router: "off" as const, current: true, startedAt: null, detail: null, routes: [], networks: 0 })),
      restartRouter: vi.fn(async () => ({ router: "off" as const, current: true, startedAt: null, detail: null, routes: [], networks: 0 })),
    },
    firewall: {
      status: vi.fn(async () => ({ on: false, ports: [], sshPorts: [], appliedAt: null, error: null })),
    },
    system: {
      ping: fn(),
      uptimeSeconds: vi.fn(async () => 1),
      health: fn(),
      memory: fn(),
      diskUsage: fn(),
      capacity: fn(),
    },
  };
}

beforeEach(() => {
  labels = SERVER_LABELS;
  inner = fakeHost();
});

const refused = { code: "REFUSED" };

describe("a guarded host's containers", () => {
  it("lets a call on a server's container through as it was made", async () => {
    await guardHost(inner).containers.stop(CONTAINER, 60);
    expect(inner.containers.stop).toHaveBeenCalledWith(CONTAINER, 60);
  });

  it.each([
    ["no Aethera labels", { maintainer: "someone" }],
    ["a module's container", { "aethera.type": "module", "aethera.project": "x", "aethera.identifier": "y" }],
    ["labels that name no server", { "aethera.type": "minecraft", "aethera.project": "../x", "aethera.identifier": "y" }],
  ])("refuses a container with %s", async (_what, given) => {
    labels = given;
    const host = guardHost(inner);
    for (const call of [
      () => host.containers.start(CONTAINER),
      () => host.containers.stop(CONTAINER, 10),
      () => host.containers.remove(CONTAINER, { mode: "force" }),
      () => host.containers.sendLine(CONTAINER, "say hi"),
      () => host.containers.tailLogs(CONTAINER, 10),
      () => host.containers.metrics(CONTAINER),
    ]) {
      await expect(call()).rejects.toMatchObject(refused);
    }
    expect(inner.containers.start).not.toHaveBeenCalled();
    expect(inner.containers.remove).not.toHaveBeenCalled();
    expect(inner.containers.sendLine).not.toHaveBeenCalled();
  });

  it("says a container that is not there is not there, in the code the panel's rules read", async () => {
    labels = null;
    const host = guardHost(inner);
    for (const call of [
      () => host.containers.start(CONTAINER),
      () => host.containers.stop(CONTAINER, 10),
      () => host.containers.remove(CONTAINER, { mode: "force" }),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "CONTAINER_NOT_FOUND" });
      expect(isContainerNotFound(err)).toBe(true);
    }
    expect(inner.containers.start).not.toHaveBeenCalled();
  });

  it("answers an inspect of another container as if there were none", async () => {
    labels = { maintainer: "someone" };
    expect(await guardHost(inner).containers.inspect(CONTAINER)).toBeNull();
  });

  it("gives the env of a server's container only: another's is as if there were none", async () => {
    expect(await guardHost(inner).containers.givenEnv(CONTAINER)).toEqual(["EULA=TRUE"]);
    labels = { maintainer: "someone" };
    vi.mocked(inner.containers.givenEnv).mockClear();
    expect(await guardHost(inner).containers.givenEnv(CONTAINER)).toBeNull();
    expect(inner.containers.givenEnv).not.toHaveBeenCalled();
    await expect(guardHost(inner).containers.givenEnv("../etc")).rejects.toMatchObject(refused);
  });

  it.each(["../etc", "abc", "g".repeat(64), "a".repeat(65), "", 42])(
    "refuses %j as a container id",
    async (id) => {
      await expect(guardHost(inner).containers.start(id as string)).rejects.toMatchObject(refused);
      expect(inner.containers.inspect).not.toHaveBeenCalled();
    },
  );

  it("refuses a preset that is not on the list, and a spec field the host does not take", async () => {
    const host = guardHost(inner);
    await expect(host.containers.deploy(SERVER, { preset: "anything" })).rejects.toMatchObject(refused);
    await expect(
      host.containers.deploy(SERVER, { preset: "minecraft", privileged: true } as never),
    ).rejects.toMatchObject(refused);
    await expect(
      host.containers.deploy(SERVER, { preset: "minecraft", mounts: [{ source: "/" }] } as never),
    ).rejects.toMatchObject(refused);
    expect(inner.containers.deploy).not.toHaveBeenCalled();
  });

  it("takes the spec the panel builds for a server", async () => {
    const spec = {
      preset: "minecraft",
      image: "itzg/minecraft-server",
      tag: "java21",
      env: { EULA: "TRUE", MEMORY: "2048M" },
      ports: [{ container: 25565, host: 25565, protocol: "tcp" as const }],
      labels: { ...SERVER_LABELS, "aethera.config": "abc123" },
      restartPolicy: "unless-stopped",
      resources: { memory: { limit: "3072m" }, cpu: { nanoCpus: 2_000_000_000 } },
      stopTimeout: 60,
      interactive: true,
    };
    await guardHost(inner).containers.deploy(SERVER, spec);
    expect(inner.containers.deploy).toHaveBeenCalledWith(SERVER, spec);
  });

  it.each([
    ["too many variables", { env: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`K${i}`, "v"])) }],
    ["a variable that is no text", { env: { A: 1 } }],
    ["a variable name that is no name", { env: { "A=B": "x" } }],
    ["a port out of range", { ports: [{ container: 70000 }] }],
    ["too many ports", { ports: Array.from({ length: 40 }, (_, i) => ({ container: 1000 + i })) }],
    ["a restart policy it does not know", { restartPolicy: "sometimes" }],
    ["a resource it does not know", { resources: { devices: ["/dev/sda"] } }],
    ["an image with a shell in its name", { image: "x; rm -rf /" }],
  ])("refuses a spec with %s", async (_what, change) => {
    await expect(
      guardHost(inner).containers.deploy(SERVER, { preset: "minecraft", ...change } as never),
    ).rejects.toMatchObject(refused);
  });

  it("refuses a label outside the Aethera namespace", async () => {
    for (const label of ["traefik.http.routers.x.rule", "com.docker.compose.project", "maintainer"]) {
      await expect(
        guardHost(inner).containers.deploy(SERVER, { preset: "minecraft", labels: { [label]: "x" } }),
      ).rejects.toMatchObject(refused);
    }
    expect(inner.containers.deploy).not.toHaveBeenCalled();
  });

  it("lists, and reports events of, only the servers' containers", async () => {
    inner.containers.list = vi.fn(async () => [
      { id: CONTAINER, name: "aethera-mc-proj-smp", image: "i", state: "running", status: "", ports: [], created: 1 },
      { id: "b".repeat(64), name: "owner-database", image: "i", state: "running", status: "", ports: [], created: 1 },
    ]);
    inner.containers.inspect = vi.fn(async (id: string) =>
      id === CONTAINER ? { state: null, labels: SERVER_LABELS } : { state: null, labels: {} },
    );
    inner.containers.listRunningServers = vi.fn(async () => [
      { id: CONTAINER, state: "running", labels: SERVER_LABELS },
      { id: "c".repeat(64), state: "running", labels: { "aethera.type": "module", "aethera.project": "m", "aethera.identifier": "n" } },
    ]);
    let feed: ((e: unknown) => void) | undefined;
    inner.containers.watchEvents = vi.fn(async (sink) => {
      feed = sink.onEvent as never;
      return { stop() {} };
    });
    const host = guardHost(inner);

    expect((await host.containers.list({ all: true })).map((c) => c.name)).toEqual(["aethera-mc-proj-smp"]);
    expect((await host.containers.listRunningServers()).map((c) => c.id)).toEqual([CONTAINER]);

    const seen: unknown[] = [];
    await host.containers.watchEvents({ onEvent: (e) => seen.push(e), onError() {} });
    feed!({ action: "die", containerId: "b".repeat(64), attributes: { name: "owner-database", secret: "x" }, time: 1 });
    feed!({
      action: "die",
      containerId: CONTAINER,
      attributes: { ...SERVER_LABELS, exitCode: "1", "com.example.other": "x" },
      time: 2,
    });
    expect(seen).toEqual([
      { action: "die", containerId: CONTAINER, attributes: { ...SERVER_LABELS, exitCode: "1" }, time: 2 },
    ]);
  });

  it("refuses a console line with a line break or of excessive length", async () => {
    const host = guardHost(inner);
    await expect(host.containers.sendLine(CONTAINER, "say a\nop me")).rejects.toMatchObject(refused);
    await expect(host.containers.sendLine(CONTAINER, "x".repeat(5000))).rejects.toMatchObject(refused);
    expect(inner.containers.sendLine).not.toHaveBeenCalled();
  });
});

describe("a guarded host's port check", () => {
  it("asks for a port over TCP or UDP, and of nothing else", async () => {
    const host = guardHost(inner);
    for (const options of [{ protocol: "sctp" }, { protocol: "" }, { protocol: null }, { protocol: ["udp"] }, { protocol: 17 }]) {
      await expect(host.ports.check(24454, options as never)).rejects.toMatchObject(refused);
    }
    expect(inner.ports.check).not.toHaveBeenCalled();
    await host.ports.check(24454, { protocol: "udp" });
    expect(inner.ports.check).toHaveBeenCalledWith(24454, { protocol: "udp" });
  });
});

describe("a guarded host's backups", () => {
  it("reads at most 8 MiB at once", async () => {
    const host = guardHost(inner);
    await expect(host.backups.read(`${SERVER.id}/a.tar.gz`, 0, 64 * 1024 * 1024)).rejects.toMatchObject(refused);
    await expect(host.backups.read(`${SERVER.id}/a.tar.gz`, -1, 10)).rejects.toMatchObject(refused);
    await host.backups.read(`${SERVER.id}/a.tar.gz`, 0, 8 * 1024 * 1024);
    expect(inner.backups.read).toHaveBeenCalledTimes(1);
  });

  it.each([
    "../a.tar.gz",
    "a/b/c.tar.gz",
    "/etc/passwd",
    `${SERVER.id}/../../x`,
    "imports/upload-65f0000000000000000000a1-cccccccc-0000-0000-0000-000000000001.tmp",
    "imports/download-1-abc",
    "imports/1-x.tar.gz.part",
    "not-a-server/x.tar.gz",
  ])("refuses %j as the location of an archive", async (location) => {
    const host = guardHost(inner);
    await expect(host.backups.restore(SERVER, location)).rejects.toMatchObject(refused);
    await expect(host.backups.analyse(location)).rejects.toMatchObject(refused);
    await expect(host.backups.remove(location)).rejects.toMatchObject(refused);
    expect(inner.backups.restore).not.toHaveBeenCalled();
    expect(inner.backups.remove).not.toHaveBeenCalled();
  });

  it.each([`${SERVER.id}/world-2026.tar.gz`, "imports/1764000000000-My World.tar.gz"])(
    "takes %j as the location of an archive",
    async (location) => {
      await guardHost(inner).backups.analyse(location);
      expect(inner.backups.analyse).toHaveBeenCalledWith(location);
    },
  );

  it("imports only an upload or download in the import folder", async () => {
    const host = guardHost(inner);
    await expect(host.backups.importArchive(`${SERVER.id}/a.tar.gz`, "x.tar.gz")).rejects.toMatchObject(refused);
    await expect(host.backups.importArchive("imports/../../x", "x.tar.gz")).rejects.toMatchObject(refused);
    const staged = "imports/upload-65f0000000000000000000a1-cccccccc-0000-0000-0000-000000000001.tmp";
    await host.backups.importArchive(staged, "x.tar.gz");
    expect(inner.backups.importArchive).toHaveBeenCalledWith(staged, "x.tar.gz");
  });

  it("refuses a job it cannot read", async () => {
    const host = guardHost(inner);
    await expect(host.backups.runJob({ type: "backup:erase" } as never)).rejects.toMatchObject(refused);
    await expect(
      host.backups.runJob({ type: "backup:create", server: SERVER, filename: "../x", components: ["world"] }),
    ).rejects.toMatchObject(refused);
    expect(inner.backups.runJob).not.toHaveBeenCalled();
  });

  it("refuses to convert a world zip: that is done only on the panel's machine", async () => {
    const host = guardHost(inner);
    await expect(
      host.backups.runJob({
        type: "world:convert",
        staged: "upload-65f0000000000000000000a1-cccccccc-0000-0000-0000-000000000001.tmp",
        into: "restores/cccccccc-0000-0000-0000-000000000001.tar.gz",
      } as never),
    ).rejects.toMatchObject(refused);
    expect(inner.backups.runJob).not.toHaveBeenCalled();
  });
});

describe("a guarded host's files", () => {
  it("refuses a path that is too long or not text, and lets a plain one through", async () => {
    const host = guardHost(inner);
    await expect(host.files.read(SERVER, "a/".repeat(3000))).rejects.toMatchObject(refused);
    await expect(host.files.read(SERVER, 7 as never)).rejects.toMatchObject(refused);
    await expect(host.files.read({ ...SERVER, projectKey: ".." }, "x")).rejects.toMatchObject({
      code: "INVALID_SERVER_REF",
    });
    await host.files.read(SERVER, "server.properties");
    expect(inner.files.read).toHaveBeenCalledWith(SERVER, "server.properties");
  });

  it("refuses a search through more than it may look at", async () => {
    const query = { folder: "", depth: 2, extensions: ["yml"], maxBytes: 1024, limit: 100 };
    const host = guardHost(inner);
    await expect(host.textFiles.find(SERVER, { ...query, depth: 50 })).rejects.toMatchObject(refused);
    await expect(host.textFiles.find(SERVER, { ...query, limit: 1_000_000 })).rejects.toMatchObject(refused);
    await expect(host.addons.list(SERVER, "../../x" as never)).rejects.toMatchObject(refused);
    await host.textFiles.find(SERVER, query);
    expect(inner.textFiles.find).toHaveBeenCalledWith(SERVER, query);
  });
});

describe("what was left open (A15)", () => {
  it("lists only containers that carry a server's labels, whatever their names", async () => {
    inner.containers.list = vi.fn(async () => [
      { id: CONTAINER, name: "renamed-by-hand", image: "i", state: "running", status: "", ports: [], created: 1 },
      { id: "b".repeat(64), name: "aethera-mc-not-a-server", image: "i", state: "running", status: "", ports: [], created: 1 },
      { id: "c".repeat(64), name: "aethera-mc-gone", image: "i", state: "exited", status: "", ports: [], created: 1 },
    ]);
    inner.containers.inspect = vi.fn(async (id: string) => {
      if (id === CONTAINER) return { state: null, labels: SERVER_LABELS };
      if (id === "b".repeat(64)) return { state: null, labels: { "com.example": "x" } };
      return null;
    });
    expect((await guardHost(inner).containers.list({ all: true })).map((c) => c.id)).toEqual([CONTAINER]);
  });

  it("looks at a few containers at a time when it lists them, not at all at once", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(64, "0"));
    inner.containers.list = vi.fn(async () =>
      ids.map((id) => ({ id, name: `c-${id.slice(-2)}`, image: "i", state: "running", status: "", ports: [], created: 1 })),
    );
    let open = 0;
    let most = 0;
    inner.containers.inspect = vi.fn(async (id: string) => {
      open++;
      most = Math.max(most, open);
      await new Promise((r) => setTimeout(r, 5));
      open--;
      return { state: null, labels: ids.indexOf(id) % 2 === 0 ? SERVER_LABELS : {} };
    });
    const listed = await guardHost(inner).containers.list({ all: true });
    expect(listed.map((c) => c.id)).toEqual(ids.filter((_id, i) => i % 2 === 0));
    expect(inner.containers.inspect).toHaveBeenCalledTimes(40);
    expect(most).toBeLessThanOrEqual(8);
  });

  it("makes a backup only for a server whose id is a server id", async () => {
    const host = guardHost(inner);
    for (const id of ["../../etc", "65f0000000000000000000a", "65F0000000000000000000A1", "x".repeat(24)]) {
      const ref = { ...SERVER, id };
      await expect(host.backups.create(ref, { filename: "a.tar.gz", components: ["world"] }), id).rejects.toThrow();
      await expect(
        host.backups.runJob({ type: "backup:create", server: ref, filename: "a.tar.gz", components: ["world"] }, {} as never),
        id,
      ).rejects.toThrow();
    }
    expect(inner.backups.create).not.toHaveBeenCalled();
    expect(inner.backups.runJob).not.toHaveBeenCalled();
  });

  it("lets go of a download it refuses, unread", async () => {
    const good = { owner: "65f00000000000000000a0a0", id: "0f8fad5b-d9cb-469f-a165-70867728950e", size: 1 };
    for (const by of [
      null,
      { ...good, owner: "../x" },
      { ...good, id: "../../x" },
      { ...good, size: -1 },
      { ...good, size: 1.5 },
    ]) {
      let cancelled = false;
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1));
        },
        cancel() {
          cancelled = true;
        },
      });
      await expect(guardHost(inner).backups.stageStream(stream, by as never), JSON.stringify(by)).rejects.toMatchObject({
        code: "REFUSED",
      });
      expect(cancelled, JSON.stringify(by)).toBe(true);
      expect(pulled).toBeLessThanOrEqual(1);
    }
    expect(inner.backups.stageStream).not.toHaveBeenCalled();
  });

  it("lets go of an add-on stream it refuses, unread, and stops one past the most an add-on may hold", async () => {
    const refused: Array<[unknown, unknown, unknown]> = [
      [{ ...SERVER, identifier: "../x" }, "mods", "a.jar"],
      [SERVER, "config", "a.jar"],
      [SERVER, "mods", "../a.jar"],
      [SERVER, "mods", ".hidden.jar"],
    ];
    for (const [ref, kind, filename] of refused) {
      let cancelled = false;
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1));
        },
        cancel() {
          cancelled = true;
        },
      });
      const what = JSON.stringify([ref, kind, filename]);
      await expect(guardHost(inner).addons.uploadStream(ref as never, kind as never, filename as never, stream), what).rejects.toMatchObject({
        code: expect.stringMatching(/^(REFUSED|INVALID_NAME|INVALID_SERVER_REF)$/),
      });
      expect(cancelled, what).toBe(true);
      expect(pulled, what).toBeLessThanOrEqual(1);
    }
    expect(inner.addons.uploadStream).not.toHaveBeenCalled();

    // Counted as it arrives: one byte past the most an add-on may hold fails it.
    let read = 0;
    inner.addons.uploadStream = vi.fn(async (_ref, _kind, _name, stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) read += next.value.byteLength;
      return { name: "a", filename: "a.jar", size: read, modifiedAt: 0, enabled: true };
    });
    const MiB = 1024 * 1024;
    let sent = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > ADDON_MAX_BYTES) return controller.close();
        const part = new Uint8Array(sent + 8 * MiB > ADDON_MAX_BYTES ? ADDON_MAX_BYTES + 1 - sent : 8 * MiB);
        sent += part.byteLength;
        controller.enqueue(part);
      },
    });
    await expect(guardHost(inner).addons.uploadStream(SERVER, "mods", "a.jar", big)).rejects.toMatchObject({
      code: "TOO_LARGE",
      message: "An add-on holds at most 128 MiB",
      limit: ADDON_MAX_BYTES,
    });
    expect(read).toBeLessThanOrEqual(ADDON_MAX_BYTES);
  });

  it("stops a streamed upload at the most an upload may hold, counted as it arrives", async () => {
    const previous = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = "10";
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      let bytes = 0;
      const reader = stream.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) bytes += next.value.byteLength;
      return bytes;
    };
    const pieces = (...sizes: number[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const size of sizes) controller.enqueue(new Uint8Array(size));
          controller.close();
        },
      });
    inner.files.uploadStream = vi.fn(async (_ref, _path, stream) => void (await drain(stream)));
    inner.backups.stageStream = vi.fn(async (stream) => ({ staged: `imports/x-${await drain(stream)}` }));
    const by = { owner: "65f00000000000000000a0a0", id: "0f8fad5b-d9cb-469f-a165-70867728950e", size: 0 };
    try {
      const host = guardHost(inner);
      // The limit goes with the refusal, for a page that says it in its user's language.
      await expect(host.files.uploadStream(SERVER, "a.jar", pieces(6, 6))).rejects.toMatchObject({
        code: "TOO_LARGE",
        message: "An upload holds at most 10 bytes",
        limit: 10,
      });
      await expect(host.backups.stageStream(pieces(4, 4, 4), by)).rejects.toMatchObject({ code: "TOO_LARGE" });
      await host.files.uploadStream(SERVER, "a.jar", pieces(5, 5));
      expect(await host.backups.stageStream(pieces(10), by)).toEqual({ staged: "imports/x-10" });
    } finally {
      if (previous === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = previous;
    }
  });
});

describe("a guarded host's routing", () => {
  const route = { name: "survival", server: SERVER };
  const wish = { domain: "play.example.com", routes: [route] };

  it("passes a good wish to the host unchanged", async () => {
    await guardHost(inner).routing.apply(wish);
    expect(inner.routing.apply).toHaveBeenCalledWith(wish);
    await guardHost(inner).routing.apply({ domain: null, routes: [] });
    expect(inner.routing.apply).toHaveBeenLastCalledWith({ domain: null, routes: [] });
  });

  it("refuses a routing wish with a backend, a hostname or another field", async () => {
    const host = guardHost(inner);
    for (const bad of [
      { ...wish, routes: [{ ...route, backend: "x:1" }] },
      { ...wish, routes: [{ ...route, hostname: "a.example.com" }] },
      { ...wish, default: "survival" },
      { ...wish, "proxy-protocol": true },
      // The way to CloudNet on the panel's machine (#64): no node takes one.
      { ...wish, cloudnet: { name: "lobby", port: 44950, proxyProtocol: false } },
      { domain: wish.domain },
      "wish",
      null,
    ]) {
      await expect(host.routing.apply(bad as never)).rejects.toMatchObject(refused);
    }
    expect(inner.routing.apply).not.toHaveBeenCalled();
  });

  it("refuses a name twice, a bad name, a bad domain, routes with domain null, and 1001 routes", async () => {
    const host = guardHost(inner);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `s${i}`, server: SERVER }));
    for (const bad of [
      { ...wish, routes: [route, route] },
      { ...wish, routes: [{ ...route, name: "Survival" }] },
      { ...wish, routes: [{ ...route, name: "-a" }] },
      { ...wish, domain: "Play.Example.com" },
      { ...wish, domain: "localhost" },
      { ...wish, domain: "play.example.com." },
      { ...wish, domain: 5 },
      { domain: null, routes: [route] },
      { ...wish, routes: many(1001) },
    ]) {
      await expect(host.routing.apply(bad as never)).rejects.toMatchObject(refused);
    }
    await expect(
      host.routing.apply({ ...wish, routes: [{ ...route, server: { ...SERVER, identifier: "../x" } }] }),
    ).rejects.toMatchObject({ code: "INVALID_SERVER_REF" });
    await expect(
      host.routing.apply({ ...wish, routes: [{ ...route, server: { ...SERVER, identifier: "../x" } }] }),
    ).rejects.toMatchObject({ code: "INVALID_SERVER_REF" });
    expect(inner.routing.apply).not.toHaveBeenCalled();
    await host.routing.apply({ ...wish, routes: many(1000) });
    expect(inner.routing.apply).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a dot", { ...SERVER, identifier: "s.evil.example" }],
    ["a dotted project key", { ...SERVER, projectKey: "p.10.213.0.1.nip.io" }],
    ["a capital", { ...SERVER, projectKey: "Proj" }],
    ["an underscore", { ...SERVER, identifier: "s_1" }],
    ["a space", { ...SERVER, identifier: "s 1" }],
  ])("refuses a route to a server whose name has %s: its backend would not be one of this host's containers", async (_what, server) => {
    const host = guardHost(inner);
    await expect(host.routing.apply({ ...wish, routes: [route, { name: "other", server }] })).rejects.toMatchObject({
      code: "INVALID_SERVER_REF",
    });
    // Nor is such a server deployed as a routed one.
    await expect(host.containers.deploy(server, { preset: "minecraft", routing: { proxy: "none" } })).rejects.toMatchObject({
      code: "INVALID_SERVER_REF",
    });
    expect(inner.routing.apply).not.toHaveBeenCalled();
    expect(inner.containers.deploy).not.toHaveBeenCalled();
  });

  it("deploys a server whose name has a dot as before when it is not routed", async () => {
    const dotted = { ...SERVER, identifier: "s.1" };
    await guardHost(inner).containers.deploy(dotted, { preset: "minecraft" });
    expect(inner.containers.deploy).toHaveBeenCalledWith(dotted, { preset: "minecraft" });
  });

  it("takes no arguments for the status and for a restart", async () => {
    const host = guardHost(inner);
    await host.routing.status();
    await host.routing.restartRouter();
    await expect((host.routing.status as (x: unknown) => Promise<unknown>)(1)).rejects.toMatchObject(refused);
    await expect((host.routing.restartRouter as (x: unknown) => Promise<unknown>)({})).rejects.toMatchObject(refused);
  });

  it("takes routing and proxyOff in a spec only from their sets", async () => {
    const host = guardHost(inner);
    for (const proxy of ["paper", "fabric", "neoforge", "none"]) {
      await host.containers.deploy(SERVER, { preset: "minecraft", routing: { proxy } as never, proxyOff: "paper" });
    }
    expect(inner.containers.deploy).toHaveBeenCalledTimes(4);
    for (const change of [
      { routing: { proxy: "velocity" } },
      { routing: { proxy: "paper", extra: 1 } },
      { routing: {} },
      { routing: "paper" },
      { proxyOff: "none" },
      { proxyOff: "velocity" },
    ]) {
      await expect(
        host.containers.deploy(SERVER, { preset: "minecraft", ...change } as never),
      ).rejects.toMatchObject(refused);
    }
    expect(inner.containers.deploy).toHaveBeenCalledTimes(4);
  });

  it("drops the labels under aethera.route. from a spec", async () => {
    await guardHost(inner).containers.deploy(SERVER, {
      preset: "minecraft",
      labels: { ...SERVER_LABELS, "aethera.route.proxy": "paper", "aethera.routed": "x" },
    });
    expect(inner.containers.deploy).toHaveBeenCalledWith(SERVER, {
      preset: "minecraft",
      labels: { ...SERVER_LABELS, "aethera.routed": "x" },
    });
  });
});

describe("a guarded host's firewall", () => {
  it("passes firewall.status through and refuses an argument", async () => {
    const host = guardHost(inner);
    expect(await host.firewall.status()).toEqual({ on: false, ports: [], sshPorts: [], appliedAt: null, error: null });
    expect(inner.firewall.status).toHaveBeenCalledTimes(1);
    await expect((host.firewall.status as (x: unknown) => Promise<unknown>)(1)).rejects.toMatchObject(refused);
    await expect((host.firewall.status as (x: unknown) => Promise<unknown>)({})).rejects.toMatchObject(refused);
    expect(inner.firewall.status).toHaveBeenCalledTimes(1);
  });
});
