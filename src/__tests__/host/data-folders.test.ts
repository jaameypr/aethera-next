import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { listDataFolders } from "@/host/local";
import { FIREWALL_DIR, PORTS_FILE } from "@/host/rules/firewall";

// What a move of the panel shows of the data folder: every folder no server
// claims (a deleted server's, one moved aside), with its size.

let dir: string;
const before = process.env.AETHERA_DATA_DIR;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-data-"));
  process.env.AETHERA_DATA_DIR = dir;
});

afterEach(async () => {
  if (before === undefined) delete process.env.AETHERA_DATA_DIR;
  else process.env.AETHERA_DATA_DIR = before;
  await rm(dir, { recursive: true, force: true });
});

describe("the folders of the data folder", () => {
  it("lists the folders no server claims, with their size, and leaves the rest out", async () => {
    await mkdir(path.join(dir, "alpha-survival", "world"), { recursive: true });
    await writeFile(path.join(dir, "alpha-survival", "world", "level.dat"), "x".repeat(100));
    await mkdir(path.join(dir, "beta-gone"), { recursive: true });
    await writeFile(path.join(dir, "beta-gone", "a"), "y".repeat(40));
    await mkdir(path.join(dir, ".orphaned-beta-gone-2026-01-01T00-00-00-000Z"));
    await writeFile(path.join(dir, ".orphaned-beta-gone-2026-01-01T00-00-00-000Z", "b"), "z".repeat(7));
    await mkdir(path.join(dir, ".mrpack-uploads"));
    await mkdir(path.join(dir, ".uploads-in-pieces"));
    await writeFile(path.join(dir, "loose-file"), "not a folder");

    const found = await listDataFolders(new Set(["alpha-survival"]));
    expect(found).toEqual([
      { name: ".orphaned-beta-gone-2026-01-01T00-00-00-000Z", bytes: 7 },
      { name: "beta-gone", bytes: 40 },
    ]);
  });

  it("leaves the router's folder out: it is no server's", async () => {
    await mkdir(path.join(dir, ".aethera-router", "routes"), { recursive: true });
    await writeFile(path.join(dir, ".aethera-router", "routes", "routes.json"), '{"mappings":{}}');
    await mkdir(path.join(dir, "beta-gone"));

    expect((await listDataFolders(new Set())).map((f) => f.name)).toEqual(["beta-gone"]);
  });

  it("leaves the firewall's folder out: it is the runner's and the sync's", async () => {
    await mkdir(path.join(dir, FIREWALL_DIR));
    await writeFile(path.join(dir, FIREWALL_DIR, PORTS_FILE), "[]");
    await mkdir(path.join(dir, "beta-gone"));

    expect((await listDataFolders(new Set())).map((f) => f.name)).toEqual(["beta-gone"]);
  });

  it("does not follow a link, and says nothing of an empty or missing data folder", async () => {
    if (process.platform !== "win32") {
      const outside = await mkdtemp(path.join(os.tmpdir(), "aethera-outside-"));
      await writeFile(path.join(outside, "secret"), "s".repeat(500));
      await symlink(outside, path.join(dir, "linked"));
      expect(await listDataFolders(new Set())).toEqual([]);
      await rm(outside, { recursive: true, force: true });
    }
    await rm(dir, { recursive: true, force: true });
    expect(await listDataFolders(new Set())).toEqual([]);
  });
});
