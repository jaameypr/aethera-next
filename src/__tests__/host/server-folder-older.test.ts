import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";

// A server's folder is `<project>-<identifier>`. A folder of the older naming,
// `<identifier>` alone, is used (and renamed to the new name) only when the
// host is told the server may use it; a new server never takes one over, and
// removing a server removes its own folder and nothing else.

let root: string;
let run: string;
let storage: typeof import("@/host/local/storage");

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-older-folder-"));
  run = path.join(root, "run");
  process.env.AETHERA_DATA_DIR = run;
  storage = await import("@/host/local/storage");
});

afterAll(async () => {
  delete process.env.AETHERA_DATA_DIR;
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await rm(run, { recursive: true, force: true });
  await mkdir(run, { recursive: true });
});

async function folder(name: string, content: string) {
  await mkdir(path.join(run, name), { recursive: true });
  await writeFile(path.join(run, name, "level.dat"), content);
}

const content = (name: string) => readFile(path.join(run, name, "level.dat"), "utf8").catch(() => null);
const exists = (name: string) =>
  stat(path.join(run, name)).then(
    () => true,
    () => false,
  );

const yes = async () => true;
const no = async () => false;

describe("the folder of the older naming", () => {
  it("is never taken over without being asked about", async () => {
    await folder("smp", "someone's");

    expect(await storage.resolveServerDataPath("x", "smp")).toBe(path.join(run, "x-smp"));
    await storage.ensureServerDir("x", "smp");

    expect(await content("smp")).toBe("someone's");
    expect(await content("x-smp")).toBe(null);
  });

  it("is used and renamed for a server that may use it", async () => {
    await folder("smp", "mine");

    expect(await storage.resolveServerDataPath("x", "smp", yes)).toBe(path.join(run, "smp"));
    await storage.ensureServerDir("x", "smp", yes);

    expect(await exists("smp")).toBe(false);
    expect(await content("x-smp")).toBe("mine");
  });

  it("is left alone for a server that may not use it", async () => {
    await folder("smp", "someone's");

    expect(await storage.resolveServerDataPath("x", "smp", no)).toBe(path.join(run, "x-smp"));
    await storage.ensureServerDir("x", "smp", no);

    expect(await content("smp")).toBe("someone's");
    expect(await exists("x-smp")).toBe(true);
  });

  it("is not asked about when the server has its own folder", async () => {
    await folder("smp", "someone's");
    await folder("x-smp", "mine");
    const ask = vi.fn(yes);

    expect(await storage.resolveServerDataPath("x", "smp", ask)).toBe(path.join(run, "x-smp"));
    await storage.ensureServerDir("x", "smp", ask);

    expect(ask).not.toHaveBeenCalled();
    expect(await content("smp")).toBe("someone's");
  });
});

describe("removing a server's folder", () => {
  it("removes its own folder and leaves a folder of its identifier alone", async () => {
    await folder("x-smp", "mine");
    await folder("smp", "someone's");

    await storage.deleteServerDir("x", "smp", yes);

    expect(await exists("x-smp")).toBe(false);
    expect(await content("smp")).toBe("someone's");
  });

  it("removes a link in the folder as the link it is, and nothing behind it", async () => {
    await folder("x-smp", "mine");
    await folder("elsewhere", "not the server's");
    await symlink(path.join(run, "elsewhere"), path.join(run, "x-smp", "linked"), "dir");

    await storage.deleteServerDir("x", "smp");

    expect(await exists("x-smp")).toBe(false);
    expect(await content("elsewhere")).toBe("not the server's");
  });

  it("removes a link that stands where the server's folder should be, and nothing behind it", async () => {
    await folder("elsewhere", "not the server's");
    await symlink(path.join(run, "elsewhere"), path.join(run, "x-smp"), "dir");

    await storage.deleteServerDir("x", "smp");

    expect(await exists("x-smp")).toBe(false);
    expect(await content("elsewhere")).toBe("not the server's");
  });

  it("removes the folder of the older naming only for a server that may use it", async () => {
    await folder("smp", "someone's");

    await storage.deleteServerDir("x", "smp", no);
    expect(await content("smp")).toBe("someone's");

    await storage.deleteServerDir("x", "smp", yes);
    expect(await exists("smp")).toBe(false);
  });
});
