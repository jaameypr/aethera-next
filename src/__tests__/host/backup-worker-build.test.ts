import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile, readFile } from "node:fs/promises";
import { importsOf } from "./imports";

// The backup worker is built from the host code: it reaches a server's
// folder only through the code in src/host/local/contained-file.ts, which on
// Linux goes down one open folder at a time. It keeps no copy of that code
// of its own, so nothing a plugin does with links while a backup runs can
// make it pack a file from outside the server's folder.

const REPO = path.resolve(__dirname, "..", "..", "..");
const LOADER = path.join(REPO, "scripts", "backup-worker.js");
const WORKER = path.join(REPO, "src", "host", "worker", "backup-worker.ts");
const ARCHIVES = path.join(REPO, "src", "host", "local", "backup-archives.ts");

describe("the backup worker's code", () => {
  it("keeps no file code of its own in the script that is started", () => {
    const source = readFileSync(LOADER, "utf-8");
    for (const helper of [
      "openInside",
      "walkInside",
      "lookInside",
      "assertOpenedIs",
      "ensureFolderInside",
      "openForReplaceInside",
      "resolveServerDir",
      "unlinkName",
    ]) {
      expect(source, helper).not.toMatch(new RegExp(`function\\s+\\*?\\s*${helper}\\b`));
    }
    expect(importsOf(source)).not.toContain("tar-stream");
    expect(importsOf(source)).not.toContain("node:fs/promises");
  });

  it("is host code that packs and unpacks through the handle-anchored file code", () => {
    expect(importsOf(readFileSync(WORKER, "utf-8"))).toContain("../local/backup-archives");
    const archives = importsOf(readFileSync(ARCHIVES, "utf-8"));
    expect(archives).toContain("./contained-file");
    // No Docker client is loaded to pack a folder.
    expect(archives).not.toContain("./deps");
    expect(archives).not.toContain("./docker-client");
  });
});

describe("the backup worker built into one file", () => {
  let root: string;
  let bundle: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "aethera-worker-build-"));
    const { buildRuntime } = (await import(
      path.join(REPO, "scripts", "build-runtime.mjs")
    )) as { buildRuntime(options: { outdir: string; only?: string[] }): Promise<Record<string, string>> };
    const built = await buildRuntime({ outdir: path.join(root, "dist"), only: ["backup-worker"] });
    bundle = built["backup-worker"];
  }, 120_000);

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function run(script: string, input: unknown): Promise<{ code: number | null; lines: { t: string; result?: unknown; message?: string }[] }> {
    return new Promise((resolve, reject) => {
      // Run from a folder with no node_modules above it: the file stands alone.
      const child = spawn(process.execPath, [script], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          code,
          lines: out
            .split("\n")
            .filter((l) => l.trim())
            .map((l) => JSON.parse(l)),
        }),
      );
      child.stdin.end(JSON.stringify(input));
    });
  }

  it("carries no Docker client: the worker never loads the host's Docker code", async () => {
    expect(await readFile(bundle, "utf-8")).not.toMatch(/dockerode|docker-modem/);
  });

  it("packs a server's folder and restores it, with no node_modules beside it", async () => {
    const data = path.join(root, "run");
    const backup = path.join(root, "backup");
    const server = { id: "65f0000000000000000000aa", projectKey: "proj", identifier: "mc" };
    const folder = path.join(data, "proj-mc");
    await mkdir(path.join(folder, "world"), { recursive: true });
    await mkdir(backup, { recursive: true });
    await writeFile(path.join(folder, "world", "level.dat"), "level");

    const copy = path.join(root, "alone", "backup-worker.cjs");
    await mkdir(path.dirname(copy), { recursive: true });
    await writeFile(copy, await readFile(bundle));

    const made = await run(copy, {
      dirs: { data, backup },
      job: { type: "backup:create", server, filename: "b.tar.gz", components: ["world"] },
    });
    expect(made.code).toBe(0);
    const result = made.lines.find((l) => l.t === "result")?.result as { location: string; size: number };
    expect(result.location).toBe(`${server.id}/b.tar.gz`);
    expect(result.size).toBe((await stat(path.join(backup, server.id, "b.tar.gz"))).size);

    await writeFile(path.join(folder, "world", "level.dat"), "changed");
    const restored = await run(copy, {
      dirs: { data, backup },
      job: { type: "backup:restore", server, location: result.location, components: ["world"] },
    });
    expect(restored.code).toBe(0);
    expect(await readFile(path.join(folder, "world", "level.dat"), "utf-8")).toBe("level");
  });
});
