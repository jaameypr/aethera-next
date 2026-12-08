import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { createLocalHost } from "@/host/local";
import { guardHost } from "@/host/guard";
import { answerError, createHandlers, type Handlers, type RunnerTransfersApi, type StreamFeed } from "@/host/runner/handlers";
import { RunnerStreams } from "@/host/runner/streams";
import { keepBackupFolderClean } from "@/host/runner/sweep";
import { restoreCopyLocation } from "@/host/paths";
import { TRANSFER_MAX_BYTES } from "@/host/protocol/messages";
import type { BackupProgress, Host, ServerRef } from "@/host/types";

// A node's backups as its runner keeps them: made and restored by the same
// worker the panel runs, in the node's own backup folder; moved to and from
// the panel only as a transfer. Whoever signed the order, a restore writes
// nothing outside the server's folder, and an archive is named by where it is
// in the backup folder, never by a path.

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");
const STREAM = "abcdefghijklmnopqrstuv";
const TRANSFER = "ABCDEFGHIJKLMNOPQRSTUV";

let root: string;
let backupDir: string;
let host: Host;
let handlers: Handlers;
let streams: RunnerStreams;
let counter = 0;
let workerBefore: string | undefined;
const fromPanel = new Map<string, Uint8Array>();
const toPanel = new Map<string, { bytes: Buffer; size?: number }>();
const received: { id: string; maxBytes: number; size?: number }[] = [];

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

const transfers: RunnerTransfersApi = {
  receive(id, options) {
    received.push({ id, maxBytes: options.maxBytes, ...(options.size !== undefined ? { size: options.size } : {}) });
    const bytes = fromPanel.get(id);
    if (!bytes) throw new Error("No such transfer");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytes.byteLength) controller.enqueue(bytes);
        controller.close();
      },
    });
    return { stream, done: Promise.resolve({ bytes: bytes.byteLength, sha256: "" }) };
  },
  async send(id, source, options) {
    const bytes = await bytesOf(source);
    toPanel.set(id, { bytes, ...(options.size !== undefined ? { size: options.size } : {}) });
    return { bytes: bytes.byteLength, sha256: "" };
  },
};

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-backups-"));
  backupDir = path.join(root, "backup");
  const dirOf = (projectKey: string, identifier: string) => path.join(root, "run", `${projectKey}-${identifier}`);
  host = guardHost(
    createLocalHost({
      docker: {} as never,
      storage: {
        getDataDir: () => path.join(root, "run"),
        getBackupDir: () => backupDir,
        getUploadDir: () => path.join(root, "upload"),
        getServerDataPath: dirOf,
        resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
        ensureServerDir: async () => {},
        deleteServerDir: async () => {},
        getServerDirSize: async () => 0,
      },
    }),
  );
  streams = new RunnerStreams();
  handlers = createHandlers({ host, transfers, streams });
  workerBefore = process.env.AETHERA_WORKER_SCRIPT;
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
});

afterAll(async () => {
  if (workerBefore === undefined) delete process.env.AETHERA_WORKER_SCRIPT;
  else process.env.AETHERA_WORKER_SCRIPT = workerBefore;
  await rm(root, { recursive: true, force: true });
});

async function seed(files: Record<string, string> = {}) {
  const n = ++counter;
  const server: ServerRef = { id: `65f0000000000000000000${String(n).padStart(2, "0")}`, projectKey: "proj", identifier: `mc-${n}` };
  const dir = path.join(root, "run", `proj-${server.identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }
  return { server, dir };
}

async function writeTarGz(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  await pipeline(pack, createGzip(), createWriteStream(file));
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return answerError(err).code;
  }
  throw new Error("The order was carried out");
}

describe("a backup job on a node", () => {
  it("packs the server's folder into the node's backup folder and says how far it is", async () => {
    const s = await seed({ "world/level.dat": "level", "server.properties": "motd=x" });
    const progress: BackupProgress[] = [];
    const pushed = streams.take();
    expect(pushed.items).toEqual([]);

    const job = handlers["backups.runJob"]({
      job: { type: "backup:create", server: s.server, filename: "made.tar.gz", components: ["world", "config"] },
      stream: STREAM,
    });
    // What the runner pushes while the job runs, as the panel would take it.
    const collect = setInterval(() => {
      for (const item of streams.take().items) progress.push(...(item.progress ?? []));
    }, 10);
    const result = await job;
    clearInterval(collect);
    for (const item of streams.take().items) progress.push(...(item.progress ?? []));

    expect(result).toEqual({
      type: "backup:create",
      location: `${s.server.id}/made.tar.gz`,
      size: (await stat(path.join(backupDir, s.server.id, "made.tar.gz"))).size,
      sha256: createHash("sha256").update(await readFile(path.join(backupDir, s.server.id, "made.tar.gz"))).digest("hex"),
    });
    expect(progress.length).toBeGreaterThan(0);
    for (const p of progress) {
      expect(p.percent).toBeGreaterThanOrEqual(0);
      expect(p.percent).toBeLessThanOrEqual(100);
      expect(p.message.length).toBeLessThanOrEqual(200);
    }
    // The job's stream is over once the job is.
    expect(streams.ids()).not.toContain(STREAM);
  }, 60_000);

  it("restores an archive whose entries would leave the server's folder without writing outside it", async () => {
    const s = await seed({ "world/level.dat": "old" });
    const location = `${s.server.id}/evil.tar.gz`;
    await writeTarGz(path.join(backupDir, location), {
      "world/level.dat": "new",
      "../escaped.txt": "out",
      "world/../../escaped2.txt": "out",
    });

    await handlers["backups.runJob"]({
      job: { type: "backup:restore", server: s.server, location, components: ["world"] },
      stream: STREAM,
    });

    expect(await readFile(path.join(s.dir, "world", "level.dat"), "utf-8")).toBe("new");
    expect(await readdir(path.join(root, "run"))).not.toContain("escaped.txt");
    expect(await readdir(root)).not.toContain("escaped2.txt");
  }, 60_000);

  it("runs without telling how far it is when no stream is free", async () => {
    const s = await seed({ "world/level.dat": "x" });
    const full = new RunnerStreams({ max: 0 });
    const alone = createHandlers({ host, transfers, streams: full });
    const result = await alone["backups.runJob"]({
      job: { type: "backup:create", server: s.server, filename: "quiet.tar.gz", components: ["world"] },
      stream: STREAM,
    });
    expect(result).toMatchObject({ type: "backup:create", location: `${s.server.id}/quiet.tar.gz` });
  }, 60_000);

  it("keeps on when the panel stops following it", async () => {
    const s = await seed({ "world/level.dat": "x" });
    const job = handlers["backups.runJob"]({
      job: { type: "backup:create", server: s.server, filename: "on.tar.gz", components: ["world"] },
      stream: "bcdefghijklmnopqrstuvw",
    });
    // The runner's connection ended: every stream is stopped; the job is not.
    streams.stopAll();
    await expect(job).resolves.toMatchObject({ location: `${s.server.id}/on.tar.gz` });
  }, 60_000);

  it("is refused for an import, which is kept on the panel's machine", async () => {
    expect(
      await refusal(
        handlers["backups.runJob"]({ job: { type: "backup:import", staged: "imports/x.tmp", filename: "x.tar.gz" }, stream: STREAM }),
      ),
    ).toBe("REFUSED");
  });

  it("is refused with a field more, a stream that is not one, or a job the guard does not take", async () => {
    const s = await seed();
    const create = { type: "backup:create", server: s.server, filename: "x.tar.gz", components: ["world"] };
    expect(await refusal(handlers["backups.runJob"]({ job: create, stream: STREAM, path: "/x" }))).toBe("REFUSED");
    expect(await refusal(handlers["backups.runJob"]({ job: create, stream: "../x" }))).toBe("REFUSED");
    expect(
      await refusal(handlers["backups.runJob"]({ job: { ...create, filename: "../x.tar.gz" }, stream: STREAM })),
    ).toBe("REFUSED");
    expect(
      await refusal(
        handlers["backups.runJob"]({
          job: { type: "backup:restore", server: s.server, location: "../x.tar.gz", components: ["world"] },
          stream: STREAM,
        }),
      ),
    ).toBe("REFUSED");
  });
});

describe("a node's archives", () => {
  it("are described, measured and removed by where they are in the backup folder", async () => {
    const s = await seed();
    const location = `${s.server.id}/kept.tar.gz`;
    await writeTarGz(path.join(backupDir, location), { "world/level.dat": "1", "plugins/a.jar": "2" });

    const described = await handlers["backups.analyse"]({ location });
    expect(described).toMatchObject({ components: { world: ["world/level.dat"], plugins: ["plugins/a.jar"] } });
    expect(await handlers["backups.size"]({ location })).toBe((await stat(path.join(backupDir, location))).size);
    expect(await handlers["backups.size"]({ location: `${s.server.id}/none.tar.gz` })).toBeNull();
    await handlers["backups.remove"]({ location });
    await expect(stat(path.join(backupDir, location))).rejects.toThrow();
  });

  it("are refused by a path", async () => {
    for (const type of ["backups.analyse", "backups.size", "backups.remove"] as const) {
      expect(await refusal(handlers[type]({ location: "../../etc/passwd" }))).toBe("REFUSED");
      expect(await refusal(handlers[type]({ location: "/etc/passwd" }))).toBe("REFUSED");
      expect(await refusal(handlers[type]({}))).toBe("REFUSED");
    }
  });

  it("are made and restored in the runner's own process", async () => {
    const s = await seed({ "world/level.dat": "level" });
    const made = (await handlers["backups.create"]({
      server: s.server,
      filename: "direct.tar.gz",
      components: ["world"],
    })) as { location: string };
    expect(made.location).toBe(`${s.server.id}/direct.tar.gz`);
    await writeFile(path.join(s.dir, "world", "level.dat"), "changed");
    await handlers["backups.restore"]({ server: s.server, location: made.location, components: ["world"] });
    expect(await readFile(path.join(s.dir, "world", "level.dat"), "utf-8")).toBe("level");
  });
});

describe("an archive moved between a node and the panel", () => {
  it("is sent whole with its size", async () => {
    const s = await seed();
    const location = `${s.server.id}/sent.tar.gz`;
    await mkdir(path.join(backupDir, s.server.id), { recursive: true });
    await writeFile(path.join(backupDir, location), "the archive");

    await handlers["backups.send"]({ location, transfer: TRANSFER });

    expect(toPanel.get(TRANSFER)).toEqual({ bytes: Buffer.from("the archive"), size: 11 });
  });

  it("is received into a server's folder of archives or a restore copy, at most as large as a transfer", async () => {
    const s = await seed();
    const id = "CDEFGHIJKLMNOPQRSTUVWX";
    fromPanel.set(id, Buffer.from("from the panel"));
    const archive = await handlers["backups.receive"]({ location: `${s.server.id}/came.tar.gz`, transfer: id, size: 14 });
    expect(archive).toEqual({ location: `${s.server.id}/came.tar.gz`, size: 14 });
    expect(received.at(-1)).toEqual({ id, maxBytes: TRANSFER_MAX_BYTES, size: 14 });

    const copy = restoreCopyLocation();
    expect(await handlers["backups.receive"]({ location: copy, transfer: id })).toEqual({ location: copy, size: 14 });
  });

  it("is refused into an import, a path, or with a transfer that is not one", async () => {
    const s = await seed();
    fromPanel.set(TRANSFER, Buffer.from("x"));
    expect(await refusal(handlers["backups.receive"]({ location: "imports/x.tar.gz", transfer: TRANSFER }))).toBe("REFUSED");
    expect(await refusal(handlers["backups.receive"]({ location: "../x.tar.gz", transfer: TRANSFER }))).toBe("REFUSED");
    expect(
      await refusal(handlers["backups.receive"]({ location: `${s.server.id}/x.tar.gz`, transfer: "short" })),
    ).toBe("REFUSED");
    expect(
      await refusal(handlers["backups.send"]({ location: `${s.server.id}/x.tar.gz`, transfer: TRANSFER, size: 1 })),
    ).toBe("REFUSED");
  });
});

describe("the backup folder of a node", () => {
  it("is cleared of old restore copies when the runner starts and then and again", async () => {
    const old = restoreCopyLocation();
    await mkdir(path.join(backupDir, "restores"), { recursive: true });
    await writeFile(path.join(backupDir, old), "old");
    const longAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    await utimes(path.join(backupDir, old), longAgo, longAgo);

    const stop = new AbortController();
    let sweeps = 0;
    const counted: Host = {
      ...host,
      backups: {
        ...host.backups,
        sweepStaged: async (maxAgeMs) => {
          sweeps++;
          return host.backups.sweepStaged(maxAgeMs);
        },
      },
    };
    keepBackupFolderClean(counted, { everyMs: 20, signal: stop.signal, log: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop.abort();
    const after = sweeps;
    await new Promise((resolve) => setTimeout(resolve, 60));

    await expect(stat(path.join(backupDir, old))).rejects.toThrow();
    expect(after).toBeGreaterThanOrEqual(2);
    expect(sweeps).toBe(after);
  });
});

describe("a progress line a runner keeps for the panel", () => {
  it("is the latest one only, cut to what the panel takes", async () => {
    const kept = new RunnerStreams();
    let feed: StreamFeed | undefined;
    await kept.open(STREAM, async (f) => {
      feed = f;
      return { stop: () => {} };
    });
    feed!.progress({ percent: 10, message: "first" });
    feed!.progress({ percent: 250, message: "x".repeat(500) });
    const pushed = kept.take();
    expect(pushed.items).toEqual([{ stream: STREAM, progress: [{ percent: 100, message: "x".repeat(200) }] }]);
    feed!.progress({ percent: Number.NaN, message: "odd" });
    expect(kept.take().items).toEqual([{ stream: STREAM, progress: [{ percent: 0, message: "odd" }] }]);
    expect(kept.take().items).toEqual([]);
  });
});
