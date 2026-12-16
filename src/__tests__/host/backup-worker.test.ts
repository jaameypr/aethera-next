import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createGunzip, createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import archiver from "archiver";

// scripts/backup-worker.js run as what it is: a process of its own. It is
// told what to do on its standard input and answers on its standard output.
// It knows no database.

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

let root: string;
let dataDir: string;
let backupDir: string;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-worker-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  await mkdir(dataDir, { recursive: true });
  await mkdir(backupDir, { recursive: true });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

interface WorkerLine {
  t: string;
  percent?: number;
  message?: string;
  result?: Record<string, unknown>;
  input?: boolean;
}

interface WorkerRun {
  code: number | null;
  lines: WorkerLine[];
  result?: Record<string, unknown>;
  error?: string;
  stderr: string;
}

/** Starts the worker, hands it `input` and waits for it to end. */
function runWorker(input: unknown, raw = false, nodeArgs: string[] = []): Promise<WorkerRun> {
  return new Promise((resolve, reject) => {
    // No database address: the worker must not look for one.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== "MONGODB_URI"),
    ) as NodeJS.ProcessEnv;

    const child = spawn(process.execPath, [...nodeArgs, SCRIPT], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const lines = stdout
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as WorkerLine);
      resolve({
        code,
        lines,
        result: lines.find((line) => line.t === "result")?.result,
        error: lines.find((line) => line.t === "error")?.message,
        stderr,
      });
    });
    child.stdin.end(raw ? String(input) : JSON.stringify(input));
  });
}

const dirs = () => ({ data: dataDir, backup: backupDir, upload: path.join(root, "world_upload") });

async function seedServer(files: Record<string, string>, folder?: (identifier: string) => string) {
  const identifier = `mc-${++counter}`;
  const server = { id: `65f0000000000000000000${String(counter).padStart(2, "0")}`, projectKey: "proj", identifier };
  const dir = path.join(dataDir, folder ? folder(identifier) : `proj-${identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }
  return {
    server,
    dir,
    content: (file: string) => readFile(path.join(dir, file), "utf-8"),
    exists: (file: string) => exists(path.join(dir, file)),
  };
}

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function writeTarGz(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  await pipeline(pack, createGzip(), createWriteStream(file));
}

async function writeZip(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const archive = archiver("zip");
  const done = pipeline(archive, createWriteStream(file));
  for (const [name, content] of Object.entries(entries)) archive.append(content, { name });
  await archive.finalize();
  await done;
}

/** The names and contents of the files in a .tar.gz. */
async function readTarGz(file: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        if (header.type === "file") entries[header.name] = Buffer.concat(chunks).toString("utf-8");
        next();
      });
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
    createReadStream(file).pipe(createGunzip()).pipe(extract);
  });
  return entries;
}

describe("the worker creating a backup", () => {
  it("packs the chosen components into the server's backup folder and says where", async () => {
    const s = await seedServer({
      "world/level.dat": "level",
      "world_nether/DIM-1/r.mca": "nether",
      "server.properties": "motd=Hi",
      "bukkit.yml": "a: 1",
      "config/mod/settings.toml": "b = 2",
      "mods/a.jar": "mod",
      "logs/latest.log": "log",
    });

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:create",
        server: s.server,
        filename: "first.tar.gz",
        components: ["world", "config"],
      },
    });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    const archive = path.join(backupDir, s.server.id, "first.tar.gz");
    expect(run.result).toEqual({
      type: "backup:create",
      location: `${s.server.id}/first.tar.gz`,
      size: (await stat(archive)).size,
      // Of the bytes as they were written.
      sha256: createHash("sha256").update(await readFile(archive)).digest("hex"),
    });
    expect(await readTarGz(archive)).toEqual({
      "world/level.dat": "level",
      "world_nether/DIM-1/r.mca": "nether",
      "server.properties": "motd=Hi",
      "bukkit.yml": "a: 1",
      "config/mod/settings.toml": "b = 2",
    });
  });

  it("says how far it is before it says what came of it", async () => {
    const s = await seedServer({ "world/level.dat": "level" });

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:create", server: s.server, filename: "p.tar.gz", components: ["world"] },
    });

    const kinds = run.lines.map((line) => line.t);
    expect(kinds[0]).toBe("progress");
    expect(kinds[kinds.length - 1]).toBe("result");
    expect(kinds.filter((kind) => kind === "result")).toHaveLength(1);
    for (const line of run.lines.filter((l) => l.t === "progress")) {
      expect(typeof line.percent).toBe("number");
      expect(typeof line.message).toBe("string");
    }
  });

  it("packs the folder of the older naming when the host names it as the server's", async () => {
    const s = await seedServer({ "world/level.dat": "old" }, (identifier) => identifier);

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:create", server: s.server, filename: "l.tar.gz", components: ["world"] },
      folder: s.server.identifier,
    });

    expect(run.code).toBe(0);
    expect(await readTarGz(path.join(backupDir, s.server.id, "l.tar.gz"))).toEqual({
      "world/level.dat": "old",
    });
  });

  it("does not look for a folder of the older naming by itself", async () => {
    // Whether a server may use it, only the panel can tell: another server
    // could have the same identifier.
    const s = await seedServer({ "world/level.dat": "someone's" }, (identifier) => identifier);

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:create", server: s.server, filename: "n.tar.gz", components: ["world"] },
    });

    expect(run.code).toBe(0);
    expect(await readTarGz(path.join(backupDir, s.server.id, "n.tar.gz"))).toEqual({});
  });

  it.each([
    ["another server's folder", "proj-other"],
    ["a path", "../run"],
    ["the data directory itself", "."],
    ["not a name", 7],
  ])("refuses a folder that is %s", async (_what, folder) => {
    const s = await seedServer({ "world/level.dat": "level" });
    await mkdir(path.join(dataDir, "proj-other", "world"), { recursive: true });
    await writeFile(path.join(dataDir, "proj-other", "world", "level.dat"), "other");

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:create", server: s.server, filename: "f.tar.gz", components: ["world"] },
      folder,
    });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not the folder of this server");
    expect(await exists(path.join(backupDir, s.server.id, "f.tar.gz"))).toBe(false);
  });

  it.each([
    ["a file name with a path in it", { filename: "../escaped.tar.gz" }],
    ["a file name that is a path", { filename: "a/b.tar.gz" }],
    ["a server whose project key climbs out", { server: { projectKey: "..", identifier: "x", id: "65f000000000000000000099" } }],
    ["a server whose identifier holds a path", { server: { projectKey: "proj", identifier: "a/../../b", id: "65f000000000000000000099" } }],
    ["a server whose id holds a path", { server: { projectKey: "proj", identifier: "mc", id: "../outside" } }],
    ["a server whose project key starts with a dot", { server: { projectKey: ".orphaned-proj", identifier: "mc", id: "65f000000000000000000099" } }],
    ["a component it does not know", { components: ["world", "../../etc"] }],
  ])("refuses %s", async (_what, change) => {
    const s = await seedServer({ "world/level.dat": "level" });

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:create",
        server: s.server,
        filename: "ok.tar.gz",
        components: ["world"],
        ...change,
      },
    });

    expect(run.code).toBe(1);
    expect(run.result).toBeUndefined();
    expect(run.error).toBeTruthy();
    expect(await exists(path.join(root, "escaped.tar.gz"))).toBe(false);
    expect(await exists(path.join(backupDir, "escaped.tar.gz"))).toBe(false);
    expect(await exists(path.join(root, "outside"))).toBe(false);
  });
});

describe("the worker and a file it cannot read to the end", () => {
  it("ends the backup as failed, says which file, and leaves no archive", async () => {
    const s = await seedServer({ "world/level.dat": "level", "world/broken.dat": "x".repeat(200_000) });

    const run = await runWorker(
      {
        dirs: dirs(),
        job: { type: "backup:create", server: s.server, filename: "broken.tar.gz", components: ["world"] },
      },
      false,
      ["--require", path.resolve(__dirname, "fixtures/failing-read.cjs")],
    );

    expect(run.code).toBe(1);
    expect(run.error).toBe("Could not read world/broken.dat: EIO: i/o error, read");
    expect(await exists(path.join(backupDir, s.server.id, "broken.tar.gz"))).toBe(false);
  });
});

describe.skipIf(process.platform !== "linux")("the files the worker opens in a server's folder", () => {
  it("are opened as the host opens them: no link followed, no terminal taken, nothing waited for", async () => {
    const { constants } = await import("node:fs");
    const s = await seedServer({ "world/level.dat": "level" });
    await writeTarGz(path.join(backupDir, s.server.id, "flags.tar.gz"), { "world/level.dat": "old" });
    const record = path.join(root, `flags-${s.server.id}.txt`);
    const before = process.env.OPEN_FLAGS_FILE;
    process.env.OPEN_FLAGS_FILE = record;

    try {
      for (const job of [
        { type: "backup:create", server: s.server, filename: "made.tar.gz", components: ["world"] },
        { type: "backup:restore", server: s.server, location: `${s.server.id}/flags.tar.gz`, components: ["world"] },
      ]) {
        const run = await runWorker({ dirs: dirs(), job }, false, [
          "--require",
          path.resolve(__dirname, "fixtures/record-open-flags.cjs"),
        ]);
        expect(run.code).toBe(0);
      }
    } finally {
      if (before === undefined) delete process.env.OPEN_FLAGS_FILE;
      else process.env.OPEN_FLAGS_FILE = before;
    }

    const inServer = (await readFile(record, "utf-8"))
      .trim()
      .split("\n")
      .filter((line) => line.includes(s.dir));
    expect(inServer.length).toBeGreaterThan(0);
    for (const line of inServer) {
      const flags = Number(line.split(" ")[0]);
      expect(flags & constants.O_NOFOLLOW, line).toBe(constants.O_NOFOLLOW);
      expect(flags & constants.O_NOCTTY, line).toBe(constants.O_NOCTTY);
    }
  });
});

describe("the worker and a file it may not open", () => {
  it("ends the backup as failed and leaves no archive", async () => {
    const s = await seedServer({ "world/level.dat": "level", "world/denied.dat": "x" });

    const run = await runWorker(
      {
        dirs: dirs(),
        job: { type: "backup:create", server: s.server, filename: "denied.tar.gz", components: ["world"] },
      },
      false,
      ["--require", path.resolve(__dirname, "fixtures/failing-open.cjs")],
    );

    expect(run.code).toBe(1);
    expect(run.error).toMatch(/^Could not read world\/denied\.dat: EACCES/);
    expect(await exists(path.join(backupDir, s.server.id, "denied.tar.gz"))).toBe(false);
  });
});

describe("the worker importing a file that is no readable archive", () => {
  it.each([
    ["no archive at all", async (file: string) => writeFile(file, "this is not an archive")],
    ["a .zip with an entry that cannot be read", writeBrokenZip],
  ])("fails with a plain message for %s, and leaves nothing of it", async (_what, write) => {
    const imports = path.join(backupDir, "imports");
    await mkdir(imports, { recursive: true });
    const before = await readdir(imports);
    const staged = `imports/upload-cccccccc-0000-0000-0000-00000000000${++counter % 10}.tmp`;
    await write(path.join(backupDir, staged));

    const run = await runWorker({ dirs: dirs(), job: { type: "backup:import", staged, filename: "x.zip" } });

    expect(run.code).toBe(1);
    expect(run.error).toMatch(/^The uploaded file is not a backup archive that can be read/);
    expect(run.stderr).toBe("");
    expect(await readdir(imports)).toEqual(before);
  });
});

/** A .zip whose one entry's compressed data is broken. */
async function writeBrokenZip(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const archive = archiver("zip");
  const done = pipeline(archive, createWriteStream(file));
  archive.append("level data ".repeat(20_000), { name: "world/level.dat" });
  await archive.finalize();
  await done;
  const bytes = await readFile(file);
  const start = 30 + "world/level.dat".length;
  for (let i = start + 20; i < start + 60; i++) bytes[i] = 0xff;
  await writeFile(file, bytes);
}

describe("the worker restoring a backup", () => {
  it("restores by component what an entry's name leads to, not how it starts", async () => {
    const s = await seedServer({ "world/level.dat": "new" });
    await writeTarGz(path.join(backupDir, s.server.id, "names.tar.gz"), {
      "world/../plugins/x.jar": "not world",
      "./world/level.dat": "old",
      "world/./region/r.mca": "region",
    });

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:restore",
        server: s.server,
        location: `${s.server.id}/names.tar.gz`,
        components: ["world"],
      },
    });

    expect(run.code).toBe(0);
    expect(await s.content("world/level.dat")).toBe("old");
    expect(await s.content("world/region/r.mca")).toBe("region");
    expect(await s.exists("plugins/x.jar")).toBe(false);
  });

  it("unpacks the chosen components into the server's folder", async () => {
    const s = await seedServer({ "world/level.dat": "new", "world/session.lock": "locked" });
    await writeTarGz(path.join(backupDir, s.server.id, "r.tar.gz"), {
      "world/level.dat": "old",
      "server.properties": "motd=Old",
      "mods/a.jar": "mod",
    });

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:restore",
        server: s.server,
        location: `${s.server.id}/r.tar.gz`,
        components: ["world", "config"],
      },
    });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(run.result).toEqual({ type: "backup:restore" });
    expect(await s.content("world/level.dat")).toBe("old");
    expect(await s.content("server.properties")).toBe("motd=Old");
    expect(await s.exists("mods/a.jar")).toBe(false);
    expect(await s.exists("world/session.lock")).toBe(false);
  });

  it("leaves out an entry that would land outside the server's folder", async () => {
    const s = await seedServer({});
    await writeTarGz(path.join(backupDir, s.server.id, "evil.tar.gz"), {
      "world/../../escaped.txt": "evil",
      "world/level.dat": "ok",
    });

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:restore",
        server: s.server,
        location: `${s.server.id}/evil.tar.gz`,
        components: ["world"],
      },
    });

    expect(run.code).toBe(0);
    expect(await s.content("world/level.dat")).toBe("ok");
    expect(await exists(path.join(dataDir, "escaped.txt"))).toBe(false);
  });

  /** Runs a restore of `archive` (in the server's backup folder) on disks that say `free` bytes are free. */
  function restoreWith(
    free: number,
    s: { server: { id: string } },
    archive: string,
    components = ["world"],
    env: Record<string, string> = {},
  ) {
    const said = { AETHERA_TEST_FREE_BYTES: String(free), ...env };
    Object.assign(process.env, said);
    try {
      // The worker takes the environment as it is when it starts, at once.
      return runWorker(
        {
          dirs: dirs(),
          job: { type: "backup:restore", server: s.server, location: `${s.server.id}/${archive}`, components },
        },
        false,
        ["--require", path.resolve(__dirname, "fixtures/little-room.cjs")],
      );
    } finally {
      for (const key of Object.keys(said)) delete process.env[key];
    }
  }

  const MiB = 1024 * 1024;
  /** The margin a disk keeps free besides what a restore of a few MiB writes. */
  const MARGIN = 256 * MiB;

  it("refuses, before it unpacks anything, an archive that unpacks to more than the disk has free above its margin", async () => {
    const s = await seedServer({ "world/level.dat": "mine" });
    // Two MiB of one byte again and again: the archive itself is a few KiB.
    await writeTarGz(path.join(backupDir, s.server.id, "big.tar.gz"), {
      "world/level.dat": "theirs",
      "world/region/r.0.0.mca": "x".repeat(2 * MiB),
    });
    expect((await stat(path.join(backupDir, s.server.id, "big.tar.gz"))).size).toBeLessThan(64 * 1024);

    const run = await restoreWith(MARGIN + MiB, s, "big.tar.gz");

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not enough free space on the server's disk to restore this backup");
    // Another run may pass once there is room; the code names it for the page.
    expect(run.lines.at(-1)).toMatchObject({ t: "error", code: "NO_DISK_ROOM" });
    expect(run.lines.at(-1)).not.toHaveProperty("input");
    // How much the disk holds is not the user's to know: the numbers go to the log.
    expect(run.stderr).toMatch(/Not enough free space on the server's disk to restore this backup: more than \d+ MiB needed/);
    expect(await s.content("world/level.dat")).toBe("mine");
    expect(await s.exists("world/region/r.0.0.mca")).toBe(false);

    // With room for it, it is restored.
    const roomy = await restoreWith(MARGIN + 4 * MiB, s, "big.tar.gz");
    expect(roomy.code).toBe(0);
    expect(await s.content("world/level.dat")).toBe("theirs");
  });

  it("counts only what the restore adds: files it writes over, and components it leaves out, take no room", async () => {
    const s = await seedServer({ "world/level.dat": "mine", "world/region/r.0.0.mca": "y".repeat(2 * MiB) });
    await writeTarGz(path.join(backupDir, s.server.id, "same.tar.gz"), {
      "world/region/r.0.0.mca": "x".repeat(2 * MiB),
      "mods/huge.jar": "m".repeat(4 * MiB),
    });

    const run = await restoreWith(MARGIN + MiB, s, "same.tar.gz");

    expect(run.code).toBe(0);
    expect(await s.content("world/region/r.0.0.mca")).toBe("x".repeat(2 * MiB));
    expect(await s.exists("mods/huge.jar")).toBe(false);
    // All of it, the mods too, does not fit.
    expect((await restoreWith(MARGIN + MiB, s, "same.tar.gz", ["world", "mods"])).code).toBe(1);
    expect(await s.exists("mods/huge.jar")).toBe(false);
  });

  it("counts a file behind a link in the server's folder as nothing there: the restore replaces the link", async () => {
    const s = await seedServer({ "world/level.dat": "mine" });
    const outside = path.join(root, `elsewhere-${++counter}.mca`);
    await writeFile(outside, "z".repeat(2 * MiB));
    await mkdir(path.join(s.dir, "world", "region"), { recursive: true });
    await symlink(outside, path.join(s.dir, "world", "region", "r.0.0.mca"), "file");
    await writeTarGz(path.join(backupDir, s.server.id, "linked.tar.gz"), { "world/region/r.0.0.mca": "x".repeat(2 * MiB) });

    const run = await restoreWith(MARGIN + MiB, s, "linked.tar.gz");

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not enough free space on the server's disk to restore this backup");
    expect(await readFile(outside, "utf-8")).toBe("z".repeat(2 * MiB));
  });

  it.each([
    ["for a server", () => dataDir],
    ["for a user's directory", () => dirs().upload],
  ])("counts the rest of an upload in pieces %s under way on the disk: a restore does not take it", async (_for, folder) => {
    const s = await seedServer({ "world/level.dat": "mine" });
    await writeTarGz(path.join(backupDir, s.server.id, "beside.tar.gz"), { "world/region/r.0.0.mca": "x".repeat(2 * MiB) });
    // A user's upload of 2 MiB has just begun: all of it is still to come.
    const uploads = path.join(folder(), ".uploads-in-pieces");
    await mkdir(uploads, { recursive: true });
    const base = path.join(uploads, `upload-65f0000000000000000000aa-${randomUUID()}`);
    await writeFile(`${base}.json`, JSON.stringify({ target: { kind: "server", id: "s" }, purpose: "world", size: 2 * MiB }));
    await writeFile(`${base}.tmp`, "");
    try {
      const run = await restoreWith(MARGIN + 3 * MiB, s, "beside.tar.gz");
      expect(run.code).toBe(1);
      expect(run.error).toBe("Not enough free space on the server's disk to restore this backup");
      expect(run.stderr).toMatch(/2 MiB of it promised/);
      expect(await s.exists("world/region/r.0.0.mca")).toBe(false);
    } finally {
      await rm(`${base}.json`, { force: true });
      await rm(`${base}.tmp`, { force: true });
    }
    // Once it is gone, there is room.
    expect((await restoreWith(MARGIN + 3 * MiB, s, "beside.tar.gz")).code).toBe(0);
  });

  it("claims what it unpacks while it does: a second restore on the disk counts it, and the claim goes with the first", async () => {
    const first = await seedServer({ "world/level.dat": "one" });
    const second = await seedServer({ "world/level.dat": "two" });
    for (const s of [first, second]) {
      await writeTarGz(path.join(backupDir, s.server.id, "half.tar.gz"), { "world/region/r.0.0.mca": "x".repeat(2 * MiB) });
    }
    const hold = await mkdtemp(path.join(root, "hold-"));
    const claims = path.join(dataDir, ".room-claims");

    // Room for one of them: the first holds once it has claimed its room.
    const one = restoreWith(MARGIN + 3 * MiB, first, "half.tar.gz", ["world"], { AETHERA_TEST_HOLD_DIR: hold });
    await vi.waitFor(() => expect(exists(path.join(hold, "claimed"))).resolves.toBe(true), { timeout: 30_000, interval: 50 });
    expect((await readdir(claims)).filter((name) => name.endsWith(".json"))).toHaveLength(1);

    const two = await restoreWith(MARGIN + 3 * MiB, second, "half.tar.gz");
    expect(two.code).toBe(1);
    expect(two.error).toBe("Not enough free space on the server's disk to restore this backup");
    expect(await second.exists("world/region/r.0.0.mca")).toBe(false);

    await writeFile(path.join(hold, "go"), "");
    expect((await one).code).toBe(0);
    expect(await first.exists("world/region/r.0.0.mca")).toBe(true);
    expect(await readdir(claims)).toEqual([]);
    // Its room is free again.
    expect((await restoreWith(MARGIN + 3 * MiB, second, "half.tar.gz")).code).toBe(0);
  }, 60_000);

  it("counts an inode for each file and folder it makes, against the inodes the disk has free", async () => {
    const s = await seedServer({ "world/level.dat": "mine" });
    const files = Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`world/data/f${n}.dat`, ""]));
    await writeTarGz(path.join(backupDir, s.server.id, "many.tar.gz"), files);
    // Twenty files and their folder, and the margin of 1024 inodes.
    const few = await restoreWith(MARGIN + 4 * MiB, s, "many.tar.gz", ["world"], { AETHERA_TEST_FREE_INODES: String(21 + 1024 - 1) });
    expect(few.code).toBe(1);
    expect(few.error).toBe("Not enough free space on the server's disk to restore this backup");
    expect(await s.exists("world/data/f0.dat")).toBe(false);

    const enough = await restoreWith(MARGIN + 4 * MiB, s, "many.tar.gz", ["world"], { AETHERA_TEST_FREE_INODES: String(21 + 1024) });
    expect(enough.code).toBe(0);
    expect(await s.exists("world/data/f19.dat")).toBe(true);
  });

  it("counts a file in the blocks of the disk, and whole on a disk that copies on write", async () => {
    const s = await seedServer({ "world/level.dat": "mine", "world/region/r.0.0.mca": "y".repeat(2 * MiB) });
    await writeTarGz(path.join(backupDir, s.server.id, "tiny.tar.gz"), { "world/a": "a", "world/b": "b", "world/c": "c" });
    // Three bytes, in three blocks of 1 MiB.
    expect((await restoreWith(MARGIN + 2 * MiB, s, "tiny.tar.gz", ["world"], { AETHERA_TEST_BLOCK: String(MiB) })).code).toBe(1);
    expect(await s.exists("world/a")).toBe(false);

    // Written over, a file frees what it took; on btrfs it may not.
    await writeTarGz(path.join(backupDir, s.server.id, "over.tar.gz"), { "world/region/r.0.0.mca": "x".repeat(2 * MiB) });
    const btrfs = String(0x9123683e);
    const cow = await restoreWith(MARGIN + MiB, s, "over.tar.gz", ["world"], { AETHERA_TEST_FS_TYPE: btrfs });
    expect(cow.code).toBe(1);
    expect(await s.content("world/region/r.0.0.mca")).toBe("y".repeat(2 * MiB));
    // What the file takes, as the system says (Windows does not: its size).
    const blocks = (await stat(path.join(s.dir, "world/region/r.0.0.mca"))).blocks;
    const taken = Number.isFinite(blocks) ? blocks * 512 : 2 * MiB;
    expect((await restoreWith(MARGIN + MiB + Math.max(0, 2 * MiB - taken), s, "over.tar.gz")).code).toBe(0);
    expect(await s.content("world/region/r.0.0.mca")).toBe("x".repeat(2 * MiB));
  });

  it("says on a disk that copies on write when the restore would fit were what it writes over freed, and not otherwise", async () => {
    const s = await seedServer({ "world/level.dat": "mine", "world/region/r.0.0.mca": "y".repeat(2 * MiB) });
    const btrfs = { AETHERA_TEST_FS_TYPE: String(0x9123683e) };
    await writeTarGz(path.join(backupDir, s.server.id, "over.tar.gz"), { "world/region/r.0.0.mca": "x".repeat(2 * MiB) });
    // Written over, the file would free what it takes; counted whole, it does not fit.
    const over = await restoreWith(MARGIN + MiB, s, "over.tar.gz", ["world"], btrfs);
    expect(over.code).toBe(1);
    expect(over.error).toBe(
      "Not enough free space on the server's disk to restore this backup over the files that are there: " +
        "its file system may keep what they take while they are written over",
    );
    expect(over.lines.at(-1)).toMatchObject({ t: "error", code: "NO_DISK_ROOM" });
    expect(await s.content("world/region/r.0.0.mca")).toBe("y".repeat(2 * MiB));

    // One that would not fit either way is refused as any other.
    await writeTarGz(path.join(backupDir, s.server.id, "more.tar.gz"), {
      "world/region/r.0.0.mca": "x".repeat(2 * MiB),
      "world/region/r.1.0.mca": "z".repeat(2 * MiB),
    });
    const more = await restoreWith(MARGIN + MiB, s, "more.tar.gz", ["world"], btrfs);
    expect(more.code).toBe(1);
    expect(more.error).toBe("Not enough free space on the server's disk to restore this backup");
    // Nor on a disk that frees what is written over.
    expect((await restoreWith(MARGIN + MiB, s, "more.tar.gz")).error).toBe(
      "Not enough free space on the server's disk to restore this backup",
    );
  });

  it("says how much of the archive it has read while it checks the free space", async () => {
    const s = await seedServer({ "world/level.dat": "mine" });
    await writeTarGz(path.join(backupDir, s.server.id, "read.tar.gz"), { "world/level.dat": "theirs" });

    const run = await restoreWith(MARGIN + 4 * MiB, s, "read.tar.gz");

    expect(run.code).toBe(0);
    const said = run.lines.filter((line) => line.t === "progress").map((line) => line.message);
    const checked = said.indexOf("Checking the free space… (100 %)");
    expect(checked).toBeGreaterThan(said.indexOf("Checking the free space…"));
    expect(checked).toBeLessThan(said.indexOf("Extracting backup…"));
  });

  it("shrinks its claim as it unpacks: what is written is on the disk, not promised as well", async () => {
    const s = await seedServer({ "world/level.dat": "mine" });
    const files = Object.fromEntries(["a", "b", "c", "d"].map((name) => [`world/${name}.dat`, name.repeat(MiB)]));
    await writeTarGz(path.join(backupDir, s.server.id, "four.tar.gz"), files);
    const log = path.join(root, `claims-${++counter}.log`);

    const run = await restoreWith(MARGIN + 8 * MiB, s, "four.tar.gz", ["world"], { AETHERA_TEST_CLAIM_LOG: log });

    expect(run.code).toBe(0);
    const claims = (await readFile(log, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { bytes: number; inodes?: number });
    // All of it at first: four files of a MiB, four inodes.
    expect(claims[0]).toMatchObject({ bytes: 4 * MiB, inodes: 4 });
    // Then less, never more, as the files are written.
    expect(claims.length).toBeGreaterThan(1);
    for (let n = 1; n < claims.length; n++) {
      expect(claims[n].bytes).toBeLessThan(claims[n - 1].bytes);
      expect(claims[n].inodes ?? 0).toBeLessThanOrEqual(claims[n - 1].inodes ?? 0);
    }
    // Only what is still to be written: what is left before a file, never
    // between two (a shrink that came before its file's bytes were counted).
    const left = [4, 3, 2, 1].map((n) => n * MiB);
    let from = 0;
    for (const claim of claims) {
      const at = left.indexOf(claim.bytes, from);
      expect(at, JSON.stringify(claims.map((c) => c.bytes / MiB))).toBeGreaterThanOrEqual(0);
      from = at + 1;
    }
    expect(await readdir(path.join(dataDir, ".room-claims"))).toEqual([]);
  });

  it("claims the inodes it makes: a second restore on the disk counts them", async () => {
    const first = await seedServer({ "world/level.dat": "one" });
    const second = await seedServer({ "world/level.dat": "two" });
    const files = Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`world/data/f${n}.dat`, ""]));
    for (const s of [first, second]) await writeTarGz(path.join(backupDir, s.server.id, "many.tar.gz"), files);
    const hold = await mkdtemp(path.join(root, "hold-"));
    // Each makes 21 inodes: room for one with the margin of 1024, not for both.
    const inodes = { AETHERA_TEST_FREE_INODES: String(21 + 1024 + 20) };

    const one = restoreWith(MARGIN + 4 * MiB, first, "many.tar.gz", ["world"], { ...inodes, AETHERA_TEST_HOLD_DIR: hold });
    await vi.waitFor(() => expect(exists(path.join(hold, "claimed"))).resolves.toBe(true), { timeout: 30_000, interval: 50 });

    const two = await restoreWith(MARGIN + 4 * MiB, second, "many.tar.gz", ["world"], inodes);
    expect(two.code).toBe(1);
    expect(two.error).toBe("Not enough free space on the server's disk to restore this backup");
    expect(await second.exists("world/data/f0.dat")).toBe(false);

    await writeFile(path.join(hold, "go"), "");
    expect((await one).code).toBe(0);
    expect(await first.exists("world/data/f19.dat")).toBe(true);
    // Its inodes are free again.
    expect((await restoreWith(MARGIN + 4 * MiB, second, "many.tar.gz", ["world"], inodes)).code).toBe(0);
  }, 60_000);

  it.each(["../outside.tar.gz", "a/../../outside.tar.gz", "ABSOLUTE"])(
    "refuses an archive named as %j, which is not in the backup directory",
    async (name) => {
      const s = await seedServer({ "world/level.dat": "mine" });
      const outside = path.join(root, "outside.tar.gz");
      await writeTarGz(outside, { "world/level.dat": "theirs" });

      const run = await runWorker({
        dirs: dirs(),
        job: {
          type: "backup:restore",
          server: s.server,
          location: name === "ABSOLUTE" ? outside : name,
          components: ["world"],
        },
      });

      expect(run.code).toBe(1);
      expect(run.error).toBeTruthy();
      expect(await s.content("world/level.dat")).toBe("mine");
    },
  );
});

describe("the worker importing an archive", () => {
  it("takes a staged .tar.gz into the import folder and says what it holds", async () => {
    const staged = path.join(backupDir, "imports", "upload-a.tmp");
    await writeTarGz(staged, { "world/level.dat": "level", "plugins/Essentials.jar": "jar" });

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:import", staged: "imports/upload-a.tmp", filename: "My World.tar.gz" },
    });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    const result = run.result as { location: string; size: number; storedFilename: string; components: string[] };
    expect(result).toMatchObject({ type: "backup:import", storedFilename: "My World.tar.gz" });
    expect(result.location).toMatch(/^imports\/\d+-My World\.tar\.gz$/);
    expect([...result.components].sort()).toEqual(["plugins", "world"]);
    expect(result.size).toBe((await stat(path.join(backupDir, result.location))).size);
    expect(await exists(staged)).toBe(false);
  });

  it("turns a staged .zip into a .tar.gz", async () => {
    const staged = path.join(backupDir, "imports", "upload-b.tmp");
    await writeZip(staged, { "world/level.dat": "zipped", "mods/a.jar": "mod" });

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:import", staged: "imports/upload-b.tmp", filename: "pack.zip" },
    });

    expect(run.code).toBe(0);
    const result = run.result as { location: string; storedFilename: string; components: string[] };
    expect(result.storedFilename).toBe("pack.tar.gz");
    expect([...result.components].sort()).toEqual(["mods", "world"]);
    expect(await readTarGz(path.join(backupDir, result.location))).toEqual({
      "world/level.dat": "zipped",
      "mods/a.jar": "mod",
    });
    expect(await exists(staged)).toBe(false);
  });

  it("stores the archive under the last part of the name it was given", async () => {
    const staged = path.join(backupDir, "imports", "upload-c.tmp");
    await writeTarGz(staged, { "world/level.dat": "level" });

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:import", staged: "imports/upload-c.tmp", filename: "../../etc/evil.tar.gz" },
    });

    expect(run.code).toBe(0);
    const result = run.result as { location: string; storedFilename: string };
    expect(result.storedFilename).toBe("evil.tar.gz");
    expect(result.location).toMatch(/^imports\/\d+-evil\.tar\.gz$/);
    expect((await readdir(path.join(backupDir, "imports"))).some((name) => name.includes(".."))).toBe(false);
  });

  it.each(["../outside.tmp", "65f000000000000000000001/other.tar.gz", "ABSOLUTE"])(
    "refuses a staged file named as %j, which is not in the import folder",
    async (name) => {
      const outside = path.join(root, "outside.tmp");
      await writeTarGz(outside, { "world/level.dat": "x" });
      const other = path.join(backupDir, "65f000000000000000000001", "other.tar.gz");
      await writeTarGz(other, { "world/level.dat": "x" });

      const run = await runWorker({
        dirs: dirs(),
        job: { type: "backup:import", staged: name === "ABSOLUTE" ? outside : name, filename: "x.tar.gz" },
      });

      expect(run.code).toBe(1);
      expect(run.error).toBeTruthy();
      expect(await exists(outside)).toBe(true);
      expect(await exists(other)).toBe(true);
    },
  );
});

describe("the worker given something it cannot work with", () => {
  it("answers with an error to what is not JSON", async () => {
    const run = await runWorker("not json", true);

    expect(run.code).toBe(1);
    expect(run.error).toBeTruthy();
  });

  it("answers with an error to a kind of job it does not know", async () => {
    const run = await runWorker({ dirs: dirs(), job: { type: "backup:erase" } });

    expect(run.code).toBe(1);
    expect(run.error).toMatch(/unknown job type/i);
  });

  it("answers with an error when it is not told where the directories are", async () => {
    const s = await seedServer({ "world/level.dat": "x" });

    const run = await runWorker({
      job: { type: "backup:create", server: s.server, filename: "x.tar.gz", components: ["world"] },
    });

    expect(run.code).toBe(1);
    expect(run.error).toBeTruthy();
  });
});

// What is in a server's folder is written by the game, its mods and plugins.
// Any name in there may be a link to somewhere else on the host.
describe("the worker and a link in a server's folder", () => {
  async function elsewhere() {
    const dir = path.join(root, `elsewhere-${++counter}`);
    await mkdir(path.join(dir, "inner"), { recursive: true });
    await writeFile(path.join(dir, "secret.txt"), "secret");
    await writeFile(path.join(dir, "inner", "deep.txt"), "deep");
    return dir;
  }

  async function untouched(dir: string): Promise<void> {
    expect(await readdir(dir)).toEqual(["inner", "secret.txt"]);
    expect(await readdir(path.join(dir, "inner"))).toEqual(["deep.txt"]);
    expect(await readFile(path.join(dir, "secret.txt"), "utf-8")).toBe("secret");
    expect(await readFile(path.join(dir, "inner", "deep.txt"), "utf-8")).toBe("deep");
  }

  async function linkedServer() {
    const s = await seedServer({ "world/level.dat": "level", "config/a.toml": "a = 1" });
    const outside = await elsewhere();
    await symlink(path.join(outside, "secret.txt"), path.join(s.dir, "server.properties"), "file");
    await symlink(outside, path.join(s.dir, "mods"), "dir");
    await symlink(outside, path.join(s.dir, "world", "linked"), "dir");
    await symlink(path.join(outside, "secret.txt"), path.join(s.dir, "config", "link.txt"), "file");
    return { s, outside };
  }

  it("leaves the link out of a backup, with all that is behind it", async () => {
    const { s } = await linkedServer();

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:create",
        server: s.server,
        filename: "links.tar.gz",
        components: ["world", "config", "mods"],
      },
    });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(await readTarGz(path.join(backupDir, s.server.id, "links.tar.gz"))).toEqual({
      "world/level.dat": "level",
      "config/a.toml": "a = 1",
    });
  });

  it("never writes through the link on a restore: it makes way for what the archive holds", async () => {
    const { s, outside } = await linkedServer();
    const entries = {
      "server.properties": "motd=New",
      "mods/secret.txt": "from the archive",
      "mods/new.jar": "mod",
      "world/linked/secret.txt": "from the archive",
      "world/level.dat": "new",
      "config/link.txt": "from the archive",
    };
    await writeTarGz(path.join(backupDir, s.server.id, "r.tar.gz"), entries);

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:restore",
        server: s.server,
        location: `${s.server.id}/r.tar.gz`,
        components: ["world", "config", "mods"],
      },
    });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    await untouched(outside);
    for (const [name, content] of Object.entries(entries)) {
      expect(await s.content(name)).toBe(content);
    }
    expect((await lstat(path.join(s.dir, "server.properties"))).isFile()).toBe(true);
    expect((await lstat(path.join(s.dir, "mods"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(s.dir, "world", "linked"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(s.dir, "config", "link.txt"))).isFile()).toBe(true);
  });

  it("makes no link on a restore: an archive's links are left out", async () => {
    const s = await seedServer({});
    const outside = await elsewhere();
    await mkdir(path.join(backupDir, s.server.id), { recursive: true });
    const pack = tar.pack();
    pack.entry({ name: "world/evil", type: "symlink", linkname: outside });
    pack.entry({ name: "world/evil/secret.txt" }, "from the archive");
    pack.entry({ name: "world/hard", type: "link", linkname: path.join(outside, "secret.txt") });
    pack.entry({ name: "world/level.dat" }, "level");
    pack.finalize();
    await pipeline(pack, createGzip(), createWriteStream(path.join(backupDir, s.server.id, "links.tar.gz")));

    const run = await runWorker({
      dirs: dirs(),
      job: {
        type: "backup:restore",
        server: s.server,
        location: `${s.server.id}/links.tar.gz`,
        components: ["world"],
      },
    });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    await untouched(outside);
    expect((await lstat(path.join(s.dir, "world", "evil"))).isDirectory()).toBe(true);
    expect(await s.content("world/evil/secret.txt")).toBe("from the archive");
    expect(await s.content("world/level.dat")).toBe("level");
    expect(await s.exists("world/hard")).toBe(false);
  });
});

// A world zip uploaded in pieces is turned into a .tar.gz laid out as a
// server's world, in the panel's restore copies. The worker reads only the
// upload it is named and writes only the place it is named.
describe("the worker converting a world zip", () => {
  const OWNER = "65f00000000000000000a0a0";
  const uploads = () => path.join(dataDir, ".uploads-in-pieces");
  const restores = () => path.join(backupDir, "restores");

  /** A zip staged as an upload in pieces; its plain name. */
  async function stageZip(build: (archive: archiver.Archiver) => void): Promise<string> {
    const name = `upload-${OWNER}-${randomUUID()}.tmp`;
    await mkdir(uploads(), { recursive: true });
    const archive = archiver("zip");
    const done = pipeline(archive, createWriteStream(path.join(uploads(), name)));
    build(archive);
    await archive.finalize();
    await done;
    return name;
  }

  const into = () => `restores/${randomUUID()}.tar.gz`;

  async function inRestores(): Promise<string[]> {
    return readdir(restores()).catch(() => [] as string[]);
  }

  it("turns the zip into a .tar.gz of the server's world and says where and how large", async () => {
    const staged = await stageZip((a) => {
      a.append("level", { name: "My World/level.dat" });
      a.append("region", { name: "My World/region/r.0.0.mca" });
      a.append("mac", { name: "__MACOSX/My World/._level.dat" });
    });
    const location = into();

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: location } });

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    const archive = path.join(backupDir, location);
    // `unpacked`: what the world unpacks to, the entries it keeps.
    expect(run.result).toEqual({
      type: "world:convert",
      location,
      size: (await stat(archive)).size,
      unpacked: "level".length + "region".length,
    });
    expect(await readTarGz(archive)).toEqual({
      "world/level.dat": "level",
      "world/region/r.0.0.mca": "region",
    });
    // The upload is the panel's to remove once the world is in place.
    expect(await exists(path.join(uploads(), staged))).toBe(true);
    const kinds = run.lines.map((line) => line.t);
    expect(kinds[0]).toBe("progress");
    expect(kinds[kinds.length - 1]).toBe("result");
  });

  it("fails for a zip without a world, and leaves nothing behind", async () => {
    const staged = await stageZip((a) => {
      a.append("region", { name: "region/r.0.0.mca" });
      a.append("level", { name: "__MACOSX/level.dat" });
    });
    const before = await inRestores();
    const location = into();

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: location } });

    expect(run.code).toBe(1);
    expect(run.error).toBe("The zip holds no Minecraft world (no level.dat)");
    // The zip is at fault: another run with it fails the same way. The code names why.
    expect(run.lines.at(-1)).toMatchObject({ t: "error", input: true, code: "NO_WORLD" });
    expect(await inRestores()).toEqual(before);
  });

  it("says when the backup disk has no room for the converted world, not as the zip's fault, and writes nothing", async () => {
    const staged = await stageZip((a) => a.append("level", { name: "world/level.dat" }));
    const before = await inRestores();

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: into() } }, false, [
      "--require",
      path.resolve(__dirname, "fixtures/no-room.cjs"),
    ]);

    expect(run.code).toBe(1);
    // How much the disk holds is not the user's to know: the numbers go to the log.
    expect(run.error).toBe("Not enough free space in the backup folder for the converted world");
    expect(run.stderr).toMatch(
      /Not enough free space in the backup folder for the converted world: \d+ MiB needed \(with room to spare\), \d+ MiB free/,
    );
    expect(run.lines.at(-1)).not.toHaveProperty("input");
    // Another run may pass once there is room; the code names it for the page.
    expect(run.lines.at(-1)).toMatchObject({ t: "error", code: "NO_DISK_ROOM" });
    expect(await inRestores()).toEqual(before);
  });

  it("says a world zip that unpacks past the upload limit as the zip's fault, with its code and the limit", async () => {
    const staged = await stageZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.append(Buffer.alloc(3 * 1024 * 1024), { name: "world/region/r.0.0.mca" });
    });
    const before = await inRestores();
    const was = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = String(2 * 1024 * 1024);

    let run: WorkerRun;
    try {
      run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: into() } });
    } finally {
      if (was === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = was;
    }

    expect(run.code).toBe(1);
    expect(run.error).toBe("The zip unpacks to more than 2 MiB");
    expect(run.lines.at(-1)).toMatchObject({ t: "error", input: true, code: "ZIP_TOO_LARGE", limit: 2 * 1024 * 1024 });
    expect(await inRestores()).toEqual(before);
  });

  it("says in plain words, as the zip's fault, a file that is no zip and a zip it cannot read", async () => {
    const noZip = `upload-${OWNER}-${randomUUID()}.tmp`;
    await mkdir(uploads(), { recursive: true });
    await writeFile(path.join(uploads(), noZip), "not a zip at all");
    const before = await inRestores();

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged: noZip, into: into() } });

    expect(run.code).toBe(1);
    expect(run.error).toMatch(/^The zip could not be read as a world \(.+\)$/);
    expect(run.lines.at(-1)).toMatchObject({ t: "error", input: true, code: "ZIP_UNREADABLE" });
    expect(await inRestores()).toEqual(before);
  });

  it("says a full disk as it is, not as the zip's fault, and leaves no part of the copy", async () => {
    const staged = await stageZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.append("region", { name: "world/region/r.0.0.mca" });
    });
    const before = await inRestores();

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: into() } }, false, [
      "--require",
      path.resolve(__dirname, "fixtures/full-disk.cjs"),
    ]);

    expect(run.code).toBe(1);
    expect(run.error).toBe("ENOSPC: no space left on device, write");
    expect(run.lines.at(-1)).not.toHaveProperty("input");
    expect(await inRestores()).toEqual(before);
  });

  it.each([
    ["runs out of memory (Z_MEM_ERROR)", "memory", "Cannot allocate memory"],
    ["cannot make a buffer (a RangeError without a code)", "range", "Array buffer allocation failed"],
  ])("says it as it is, not as the zip's fault, when inflate %s", async (_what, how, message) => {
    const staged = await stageZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.append("region ".repeat(100), { name: "world/region/r.0.0.mca" });
    });
    const before = await inRestores();
    const was = process.env.AETHERA_TEST_INFLATE_FAILS;
    process.env.AETHERA_TEST_INFLATE_FAILS = how;

    let run: WorkerRun;
    try {
      run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: into() } }, false, [
        "--require",
        path.resolve(__dirname, "fixtures/inflate-fails.cjs"),
      ]);
    } finally {
      if (was === undefined) delete process.env.AETHERA_TEST_INFLATE_FAILS;
      else process.env.AETHERA_TEST_INFLATE_FAILS = was;
    }

    expect(run.code).toBe(1);
    expect(run.error).toBe(message);
    expect(run.lines.at(-1)).not.toHaveProperty("input");
    expect(await inRestores()).toEqual(before);
  });

  it("never puts a link or an entry that leads out into the world", async () => {
    const outside = path.join(root, `outside-${++counter}.txt`);
    await writeFile(outside, "outside");
    const withLink = await stageZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.symlink("world/region", outside);
      a.symlink("world/stats", "../../..");
    });
    const location = into();

    const linked = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged: withLink, into: location } });

    expect(linked.code).toBe(0);
    const archive = path.join(backupDir, location);
    expect(await readTarGz(archive)).toEqual({ "world/level.dat": "level" });
    const types: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const extract = tar.extract();
      extract.on("entry", (header, stream, next) => {
        types.push(String(header.type));
        stream.resume();
        stream.on("end", next);
      });
      extract.on("finish", resolve);
      extract.on("error", reject);
      createReadStream(archive).pipe(createGunzip()).pipe(extract);
    });
    expect(types).toEqual(["file"]);

    // An entry named "../x" (written as "qq/x" and renamed in the zip's bytes).
    const dotted = await stageZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.append("evil", { name: "qq/x" });
    });
    const file = path.join(uploads(), dotted);
    const bytes = await readFile(file);
    for (let at = bytes.indexOf("qq/x"); at !== -1; at = bytes.indexOf("qq/x", at + 1)) bytes.write("../x", at);
    await writeFile(file, bytes);
    const before = await inRestores();
    const elsewhere = into();

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged: dotted, into: elsewhere } });

    expect(run.code).toBe(1);
    expect(run.error).toMatch(/^The zip could not be read as a world \(/);
    expect(run.lines.at(-1)).toMatchObject({ t: "error", input: true });
    expect(await inRestores()).toEqual(before);
    expect(await exists(path.join(backupDir, "x"))).toBe(false);
    expect(await exists(path.join(path.dirname(backupDir), "x"))).toBe(false);
    expect(await readFile(outside, "utf-8")).toBe("outside");
  });

  it.each([
    ["a name with .. in it", `../upload-${"a".repeat(24)}-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.tmp`],
    ["a name in another folder", `imports/upload-${"a".repeat(24)}-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.tmp`],
    ["a name in capitals", `upload-${"A".repeat(24)}-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.tmp`],
    ["the record beside the upload", `upload-${"a".repeat(24)}-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.json`],
    ["an absolute path", "ABSOLUTE"],
    ["not a name", 7],
  ])("refuses a staged upload that is %s, and reads nothing", async (_what, name) => {
    // A world zip where each of the names might lead.
    const zipped = await stageZip((a) => a.append("level", { name: "level.dat" }));
    const zipFile = path.join(uploads(), zipped);
    const plain = `upload-${"a".repeat(24)}-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`;
    for (const place of [
      path.join(dataDir, `${plain}.tmp`),
      path.join(dataDir, "imports", `${plain}.tmp`),
      path.join(backupDir, "imports", `${plain}.tmp`),
      path.join(uploads(), `${plain}.json`),
      path.join(uploads(), `upload-${"A".repeat(24)}-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.tmp`),
    ]) {
      await mkdir(path.dirname(place), { recursive: true });
      await writeFile(place, await readFile(zipFile));
    }
    const before = await inRestores();

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "world:convert", staged: name === "ABSOLUTE" ? zipFile : name, into: into() },
    });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not an upload to convert");
    expect(await inRestores()).toEqual(before);
  });

  it.each([
    ["a path that leads out", () => `restores/../${randomUUID()}.tar.gz`],
    ["a server's backup", () => `65f000000000000000000001/${randomUUID()}.tar.gz`],
    ["the import folder", () => `imports/${randomUUID()}.tar.gz`],
    ["a restore copy that is not a .tar.gz", () => `restores/${randomUUID()}.zip`],
    ["a name that is not a fresh id", () => "restores/world.tar.gz"],
    ["a name in capitals", () => `restores/${randomUUID().toUpperCase()}.tar.gz`],
    ["a folder in capitals", () => `RESTORES/${randomUUID()}.tar.gz`],
    ["an absolute path", () => path.join(backupDir, "restores", `${randomUUID()}.tar.gz`)],
    ["the data directory", () => `../run/${randomUUID()}.tar.gz`],
    ["not a name", () => 7],
  ])("refuses to write into %s", async (_what, place) => {
    const staged = await stageZip((a) => a.append("level", { name: "level.dat" }));
    const target = place();
    const before = { restores: await inRestores(), backup: await readdir(backupDir), data: await readdir(dataDir) };

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: target } });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not an upload to convert");
    expect({ restores: await inRestores(), backup: await readdir(backupDir), data: await readdir(dataDir) }).toEqual(
      before,
    );
    if (typeof target === "string" && path.isAbsolute(target)) expect(await exists(target)).toBe(false);
  });

  it("refuses an upload that is a link, and does not read what it leads to", async () => {
    const elsewhere = path.join(root, `elsewhere-${++counter}.zip`);
    await writeZip(elsewhere, { "level.dat": "not the upload's" });
    const staged = `upload-${OWNER}-${randomUUID()}.tmp`;
    await mkdir(uploads(), { recursive: true });
    await symlink(elsewhere, path.join(uploads(), staged), "file");
    const before = await inRestores();

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: into() } });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not an upload to convert");
    expect(await inRestores()).toEqual(before);
  });

  it("refuses when the uploads' folder is a link, and does not read what it leads to", async () => {
    const elsewhere = path.join(root, `elsewhere-uploads-${++counter}`);
    const staged = `upload-${OWNER}-${randomUUID()}.tmp`;
    await writeZip(path.join(elsewhere, staged), { "level.dat": "not the upload's" });
    const data = path.join(root, `data-${counter}`);
    await mkdir(data, { recursive: true });
    await symlink(elsewhere, path.join(data, ".uploads-in-pieces"), "dir");
    const before = await inRestores();

    const run = await runWorker({
      dirs: { data, backup: backupDir },
      job: { type: "world:convert", staged, into: into() },
    });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not an upload to convert");
    expect(await inRestores()).toEqual(before);
  });

  it("refuses when the restore copies' folder is a link, and writes nothing where it leads", async () => {
    const staged = await stageZip((a) => a.append("level", { name: "level.dat" }));
    const elsewhere = path.join(root, `elsewhere-restores-${++counter}`);
    await mkdir(elsewhere, { recursive: true });
    const backup = path.join(root, `backup-${counter}`);
    await mkdir(backup, { recursive: true });
    await symlink(elsewhere, path.join(backup, "restores"), "dir");

    const run = await runWorker({
      dirs: { data: dataDir, backup },
      job: { type: "world:convert", staged, into: into() },
    });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not an upload to convert");
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("refuses when the restore copies' folder is a link that leads nowhere, and makes nothing there", async () => {
    const staged = await stageZip((a) => a.append("level", { name: "level.dat" }));
    const nowhere = path.join(root, `nowhere-${++counter}`);
    const backup = path.join(root, `backup-${counter}`);
    await mkdir(backup, { recursive: true });
    await symlink(nowhere, path.join(backup, "restores"), "dir");

    const run = await runWorker({
      dirs: { data: dataDir, backup },
      job: { type: "world:convert", staged, into: into() },
    });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not an upload to convert");
    expect(await exists(nowhere)).toBe(false);
  });

  it("refuses a place that is taken, and writes nothing through a link there", async () => {
    const staged = await stageZip((a) => a.append("level", { name: "level.dat" }));
    const outside = path.join(root, `taken-${++counter}.txt`);
    await writeFile(outside, "outside");
    const location = into();
    await mkdir(restores(), { recursive: true });
    await symlink(outside, path.join(backupDir, location), "file");

    const run = await runWorker({ dirs: dirs(), job: { type: "world:convert", staged, into: location } });

    expect(run.code).toBe(1);
    expect(run.error).toBe("Not an upload to convert");
    expect(await readFile(outside, "utf-8")).toBe("outside");
    expect((await lstat(path.join(backupDir, location))).isSymbolicLink()).toBe(true);
    await rm(path.join(backupDir, location));
  });
});
