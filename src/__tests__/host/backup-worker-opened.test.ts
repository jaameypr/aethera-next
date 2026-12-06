import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import tar from "tar-stream";

// A plugin of a running server can swap a folder for a link to another
// server's folder and back, as often as it likes, while a backup packs its
// server. The worker reaches the folder only through the host's
// handle-anchored file code, so whatever it packs is a file of its own
// server: never one of the other server.

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

let root: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "aethera-opened-")));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function runWorker(input: unknown): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", reject);
    child.on("close", resolve);
    child.stdin.end(JSON.stringify(input));
  });
}

async function contents(archive: string): Promise<string[]> {
  const found: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on("entry", (_header, stream, next) => {
      let text = "";
      stream.on("data", (chunk: Buffer) => (text += chunk.toString()));
      stream.on("end", () => {
        found.push(text);
        next();
      });
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
    createReadStream(archive).on("error", reject).pipe(createGunzip()).pipe(extract);
  });
  return found;
}

describe.skipIf(process.platform !== "linux")("a worker backup while a plugin swaps a folder for a link", () => {
  it("never packs a file of another server", async () => {
    const data = path.join(root, "run");
    const backup = path.join(root, "backup");
    const mine = path.join(data, "proj-mine");
    const other = path.join(data, "proj-other");
    for (const dir of [mine, other]) {
      await mkdir(path.join(dir, "world", "region"), { recursive: true });
    }
    for (let i = 0; i < 50; i++) {
      await writeFile(path.join(mine, "world", "region", `r.${i}.mca`), "mine");
      await writeFile(path.join(other, "world", "region", `r.${i}.mca`), "someone else's");
    }
    await mkdir(backup, { recursive: true });
    const server = { id: "65f0000000000000000000ee", projectKey: "proj", identifier: "mine" };

    // The plugin: `world/region` is a folder one moment and a link to the
    // other server's region folder the next.
    let swapping = true;
    const region = path.join(mine, "world", "region");
    const kept = path.join(mine, "world", "region.kept");
    const swapper = (async () => {
      while (swapping) {
        try {
          await rename(region, kept);
          await symlink(path.join(other, "world", "region"), region);
          await new Promise((r) => setImmediate(r));
          await unlink(region);
          await rename(kept, region);
        } catch {
          // a step that raced the worker: the next round goes on
        }
      }
    })();

    // A round may fail (the worker refuses a link it meets); the rounds that
    // end are the ones that are checked, and there must be some.
    let packedRounds = 0;
    try {
      for (let round = 0; round < 40 && packedRounds < 10; round++) {
        const code = await runWorker({
          dirs: { data, backup },
          job: { type: "backup:create", server, filename: `swap-${round}.tar.gz`, components: ["world"] },
        });
        if (code !== 0) continue;
        packedRounds++;
        const packed = await contents(path.join(backup, server.id, `swap-${round}.tar.gz`));
        expect(packed).not.toContain("someone else's");
      }
    } finally {
      swapping = false;
      await swapper;
    }
    expect(packedRounds).toBeGreaterThan(0);
  }, 120_000);
});
