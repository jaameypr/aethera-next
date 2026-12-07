import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
