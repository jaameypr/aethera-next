import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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
}

interface WorkerRun {
  code: number | null;
  lines: WorkerLine[];
  result?: Record<string, unknown>;
  error?: string;
  stderr: string;
}

/** Starts the worker, hands it `input` and waits for it to end. */
function runWorker(input: unknown, raw = false): Promise<WorkerRun> {
  return new Promise((resolve, reject) => {
    // No database address: the worker must not look for one.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== "MONGODB_URI"),
    ) as NodeJS.ProcessEnv;

    const child = spawn(process.execPath, [SCRIPT], { env, stdio: ["pipe", "pipe", "pipe"] });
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

const dirs = () => ({ data: dataDir, backup: backupDir });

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

  it("finds a server whose folder still has its old name", async () => {
    const s = await seedServer({ "world/level.dat": "old" }, (identifier) => identifier);

    const run = await runWorker({
      dirs: dirs(),
      job: { type: "backup:create", server: s.server, filename: "l.tar.gz", components: ["world"] },
    });

    expect(run.code).toBe(0);
    expect(await readTarGz(path.join(backupDir, s.server.id, "l.tar.gz"))).toEqual({
      "world/level.dat": "old",
    });
  });

  it.each([
    ["a file name with a path in it", { filename: "../escaped.tar.gz" }],
    ["a file name that is a path", { filename: "a/b.tar.gz" }],
    ["a server whose project key climbs out", { server: { projectKey: "..", identifier: "x", id: "65f000000000000000000099" } }],
    ["a server whose identifier holds a path", { server: { projectKey: "proj", identifier: "a/../../b", id: "65f000000000000000000099" } }],
    ["a server whose id holds a path", { server: { projectKey: "proj", identifier: "mc", id: "../outside" } }],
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

describe("the worker restoring a backup", () => {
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
