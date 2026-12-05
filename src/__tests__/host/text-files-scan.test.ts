import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";

// The Configuration tab looks for config files in a server's folder, where a
// world can hold many thousands of files. Only the names that could be what
// it looks for are looked at more closely (lstat), and it stops at its budget.

const fs = vi.hoisted(() => ({ statted: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (...args: Parameters<typeof real.lstat>) => {
    fs.statted.push(path.basename(String(args[0])));
    return real.lstat(...args);
  }) as typeof real.lstat;
  return { ...real, lstat, default: { ...real, lstat } };
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createLocalHost } from "@/host/local";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-text-scan-"));
  const dir = path.join(root, "run", "proj-mc", "config");
  await mkdir(path.join(dir, "region"), { recursive: true });
  for (let i = 0; i < 300; i++) await writeFile(path.join(dir, "region", `r.${i}.mca`), "x");
  for (let i = 0; i < 5; i++) await writeFile(path.join(dir, `mod-${i}.toml`), "a = 1");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function host() {
  const dirOf = (projectKey: string, identifier: string) => path.join(root, "run", `${projectKey}-${identifier}`);
  return createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => path.join(root, "run"),
      getBackupDir: () => path.join(root, "backup"),
      getUploadDir: () => path.join(root, "upload"),
      getServerDataPath: dirOf,
      resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
      ensureServerDir: async () => {},
      deleteServerDir: async () => {},
      getServerDirSize: async () => 0,
    },
  });
}

const SERVER = { id: "65f000000000000000000401", projectKey: "proj", identifier: "mc" };

describe("finding config files", () => {
  it("looks closely only at names with a wanted extension", async () => {
    fs.statted.length = 0;

    const found = await host().textFiles.find(SERVER, {
      folder: "config",
      depth: 2,
      extensions: ["toml"],
      maxBytes: 1024,
      limit: 100,
    });

    expect(found.files.map((f) => f.path).sort()).toEqual(
      [0, 1, 2, 3, 4].map((i) => `config/mod-${i}.toml`),
    );
    expect(fs.statted.filter((name) => name.endsWith(".mca"))).toEqual([]);
  });

  it("stops looking closely once its budget is spent", async () => {
    fs.statted.length = 0;

    await host().textFiles.find(SERVER, {
      folder: "config",
      depth: 2,
      extensions: ["toml"],
      maxBytes: 1024,
      limit: 2,
    });

    expect(fs.statted.filter((name) => name.endsWith(".toml")).length).toBeLessThanOrEqual(2);
  });
});
