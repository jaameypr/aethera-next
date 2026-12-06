import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { listDetailedInside } from "@/host/local/contained-file";
import { treeWithin } from "@/host/local/files";
import { addonsWithin } from "@/host/local/addons";
import type { FileNode } from "@/host/types";
import { ADDONS_LIST_MAX, FILE_TREE_MAX_BYTES, FILE_TREE_MAX_ENTRIES } from "@/host/limits";

// A folder may hold more names than a listing may hand out (a plugin that
// makes a file per player, per chunk …). The file tree and the add-on list
// take only as many as they may, while they read: never all of them first.

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-listing-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function folderWith(name: string, files: number, folders: Record<string, number> = {}): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  await Promise.all(Array.from({ length: files }, (_, i) => writeFile(path.join(dir, `f${String(i).padStart(4, "0")}.txt`), "")));
  for (const [folder, count] of Object.entries(folders)) {
    await mkdir(path.join(dir, folder), { recursive: true });
    await Promise.all(Array.from({ length: count }, (_, i) => writeFile(path.join(dir, folder, `g${i}.txt`), "")));
  }
  return dir;
}

const count = (nodes: FileNode[]): number => nodes.reduce((n, node) => n + 1 + count(node.children ?? []), 0);

describe("the names of a folder", () => {
  it("are taken up to a limit, and no further", async () => {
    const dir = await folderWith("many", 300);
    const some = await listDetailedInside(dir, [], undefined, 40);
    expect(some).toHaveLength(40);
    const dots = await listDetailedInside(dir, [], (entry) => entry.name.endsWith("7.txt"), 5);
    expect(dots).toHaveLength(5);
    expect(dots!.every((e) => e.name.endsWith("7.txt"))).toBe(true);
    expect(await listDetailedInside(dir, [])).toHaveLength(300);
  });
});

describe("a file tree", () => {
  it("holds no more entries than its budget, the levels nearest the top first", async () => {
    const dir = await folderWith("tree", 60, { a: 50, b: 50 });
    const tree = await treeWithin(dir, { entries: 100, bytes: FILE_TREE_MAX_BYTES });
    expect(count(tree)).toBe(100);
    // The whole top level, then what the budget leaves of the next.
    expect(tree).toHaveLength(62);
    expect(tree.slice(0, 2).map((n) => [n.name, n.isDirectory])).toEqual([
      ["a", true],
      ["b", true],
    ]);
    expect(tree[0].children!.length + tree[1].children!.length).toBe(38);
    // Neither folder was read whole: both say so.
    expect(tree.slice(0, 2).map((n) => n.truncated)).toEqual([true, true]);
    expect(tree.filter((n) => !n.isDirectory).every((n) => n.truncated === undefined)).toBe(true);
  });

  it("marks a folder it could not read whole for the bytes", async () => {
    const dir = await folderWith("bytes-deep", 0, { deep: 200 });
    const tree = await treeWithin(dir, { entries: FILE_TREE_MAX_ENTRIES, bytes: 4_000 });
    expect(tree[0]).toMatchObject({ name: "deep", truncated: true });
    expect(tree[0].children!.length).toBeLessThan(200);
  });

  it("does not mark a folder that holds just as many entries as the budget leaves", async () => {
    const dir = await folderWith("exact", 0, { a: 10 });
    const tree = await treeWithin(dir, { entries: 11, bytes: FILE_TREE_MAX_BYTES });
    expect(tree[0].children).toHaveLength(10);
    expect(tree[0].truncated).toBeUndefined();
    const less = await treeWithin(dir, { entries: 10, bytes: FILE_TREE_MAX_BYTES });
    expect(less[0].truncated).toBe(true);
  });

  it("reads no more of a folder than its budget", async () => {
    const dir = await folderWith("wide", 300);
    const tree = await treeWithin(dir, { entries: 100, bytes: FILE_TREE_MAX_BYTES });
    expect(count(tree)).toBe(100);
    // Sorted as the page lists them, whatever the order they were read in.
    expect(tree.map((n) => n.name)).toEqual([...tree.map((n) => n.name)].sort());
  });

  it("holds no more bytes than its budget", async () => {
    const dir = await folderWith("bytes", 200);
    const tree = await treeWithin(dir, { entries: FILE_TREE_MAX_ENTRIES, bytes: 4_000 });
    expect(count(tree)).toBeGreaterThan(0);
    expect(count(tree)).toBeLessThan(200);
    expect(Buffer.byteLength(JSON.stringify(tree))).toBeLessThanOrEqual(4_000);
  });

  it("is whole when it fits", async () => {
    const dir = await folderWith("fits", 5, { a: 3 });
    const tree = await treeWithin(dir, { entries: FILE_TREE_MAX_ENTRIES, bytes: FILE_TREE_MAX_BYTES });
    expect(count(tree)).toBe(9);
    expect(tree[0]).toMatchObject({ name: "a", isDirectory: true });
    expect(tree[0].children!.map((n) => n.name)).toEqual(["g0.txt", "g1.txt", "g2.txt"]);
    expect(JSON.stringify(tree)).not.toContain("truncated");
  });
});

describe("an add-on list", () => {
  it("holds no more add-ons than its limit, switched on and off together", async () => {
    const dir = await folderWith("addons", 0, { mods: 30, "mods/.disabled": 30 });
    const list = await addonsWithin(dir, ["mods"], 40);
    expect(list).toHaveLength(40);
    expect(list.filter((a) => a.enabled)).toHaveLength(30);
    expect(ADDONS_LIST_MAX).toBe(10_000);
  });
});
