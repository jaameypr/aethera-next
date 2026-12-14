import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { writeWhole } from "@/host/local/write-whole";

// writeWhole writes as root (routes.json, wish.json, the runner's state). Its
// temporary file <name>.<pid>.tmp has a name one can guess: whatever stands
// there is never opened, only removed, and a failed write leaves none behind
// (#92 review).

let dir: string;
let outside: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "write-whole-"));
  outside = await mkdtemp(path.join(os.tmpdir(), "write-whole-outside-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

const tmpOf = (name: string) => path.join(dir, `${name}.${process.pid}.tmp`);
const modeOf = async (p: string) => (await stat(p)).mode & 0o7777;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("writeWhole", () => {
  it("leaves no temporary file behind when the write fails, and the file before stays", async () => {
    await writeWhole(dir, "state.json", "before");
    const probe = await open(path.join(dir, "state.json"), "r");
    const handles = Object.getPrototypeOf(probe) as { writeFile: (...a: unknown[]) => Promise<void> };
    await probe.close();
    vi.spyOn(handles, "writeFile").mockRejectedValueOnce(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
    await expect(writeWhole(dir, "state.json", "after")).rejects.toThrow("no space left on device");
    expect(await readdir(dir)).toEqual(["state.json"]);
    expect(await readFile(path.join(dir, "state.json"), "utf-8")).toBe("before");
  });

  it("writes over a temporary file an earlier write left", async () => {
    await writeFile(tmpOf("state.json"), "left over from a crash, longer than the new text");
    await writeWhole(dir, "state.json", "new");
    expect(await readFile(path.join(dir, "state.json"), "utf-8")).toBe("new");
    expect(await readdir(dir)).toEqual(["state.json"]);
  });

  describe.skipIf(process.platform === "win32")("whatever stands at the temporary name", () => {
    it("removes a link there: the file it points to keeps its bytes and mode", async () => {
      const other = path.join(outside, "other");
      await writeFile(other, "keep");
      await chmod(other, 0o600);
      await symlink(other, tmpOf("routes.json"));
      await writeWhole(dir, "routes.json", "new", { file: 0o644 });
      expect(await readFile(other, "utf-8")).toBe("keep");
      expect(await modeOf(other)).toBe(0o600);
      const written = path.join(dir, "routes.json");
      expect((await lstat(written)).isFile()).toBe(true);
      expect(await readFile(written, "utf-8")).toBe("new");
      expect(await modeOf(written)).toBe(0o644);
      expect(await readdir(dir)).toEqual(["routes.json"]);
    });

    it("removes a hard link there: the other name's file keeps its bytes and mode", async () => {
      const other = path.join(outside, "other");
      await writeFile(other, "keep");
      await chmod(other, 0o600);
      await link(other, tmpOf("wish.json"));
      await writeWhole(dir, "wish.json", "new", { file: 0o644 });
      expect(await readFile(other, "utf-8")).toBe("keep");
      expect(await modeOf(other)).toBe(0o600);
      expect((await stat(other)).nlink).toBe(1);
      expect(await readFile(path.join(dir, "wish.json"), "utf-8")).toBe("new");
      expect(await modeOf(path.join(dir, "wish.json"))).toBe(0o644);
    });

    it("removes a pipe there instead of waiting on it", async () => {
      execFileSync("mkfifo", [tmpOf("state.json")]);
      const outcome = await Promise.race([
        writeWhole(dir, "state.json", "new").then(
          () => "written",
          (err: Error) => `failed: ${err.message}`,
        ),
        sleep(2000).then(() => "hung"),
      ]);
      // A writer that waits on the pipe (the open before) is let go, so the test ends either way.
      const reader = await open(tmpOf("state.json"), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
      await reader?.close();
      expect(outcome).toBe("written");
      expect(await readFile(path.join(dir, "state.json"), "utf-8")).toBe("new");
      expect(await readdir(dir)).toEqual(["state.json"]);
    });

    it("leaves no temporary file behind when the rename fails", async () => {
      await mkdir(path.join(dir, "state.json", "inner"), { recursive: true });
      await expect(writeWhole(dir, "state.json", "new")).rejects.toThrow();
      expect(await readdir(dir)).toEqual(["state.json"]);
    });
  });
});
