import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { createPanelStore } from "@/host/local";
import { uploadMaxBytes } from "@/host/limits";
import { ROOM_CLAIMS_FOLDER } from "@/host/paths";
import { claimRoom, diskKeyOf, promisedOn, sameDisk, type DiskKey } from "@/host/local/disk-room";
import { claimedIn } from "@/host/local/room-claims";
import { openRests } from "@/host/local/upload-rests";

// What is promised on a disk and not written yet, as every check of room
// reads it: the rests of uploads in pieces from their records, and the
// claims of restores, conversions and downloads. Read from files, the same in
// the panel's process and the backup worker's.

const A = "64b0f0f0f0f0f0f0f0f0f0a1";
const id = (n: number) => `aaaaaaaa-0000-0000-0000-${String(n).padStart(12, "0")}`;
const record = (size: number) => JSON.stringify({ target: { kind: "server", id: "s1" }, purpose: "world", size });

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-promises-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const tmpOf = (n: number) => path.resolve(dir, `upload-${A}-${id(n)}.tmp`);
const jsonOf = (n: number) => path.join(dir, `upload-${A}-${id(n)}.json`);
const long = () => new Date(Date.now() - 31 * 60_000);

describe("the rests of uploads in pieces", () => {
  it("count an open upload's rest with its owner, and an idle one's not at all", async () => {
    await writeFile(jsonOf(1), record(100));
    await writeFile(tmpOf(1), "x".repeat(30));
    await writeFile(jsonOf(2), record(100));
    await writeFile(tmpOf(2), "x".repeat(30));
    await utimes(tmpOf(2), long(), long());

    expect(await openRests(dir)).toEqual(new Map([[tmpOf(1), { bytes: 70, owner: A }]]));
  });

  it("count a record that cannot be read as the most an upload may hold, less what arrived, and still count the others", async () => {
    // One whose record is no JSON, and one whose record cannot be read at all (a folder).
    await writeFile(jsonOf(1), "{");
    await writeFile(tmpOf(1), "x".repeat(30));
    await mkdir(jsonOf(2));
    await writeFile(jsonOf(3), record(100));

    expect(await openRests(dir)).toEqual(
      new Map([
        [tmpOf(1), { bytes: uploadMaxBytes() - 30, owner: A }],
        [tmpOf(2), { bytes: uploadMaxBytes(), owner: A }],
        [tmpOf(3), { bytes: 100, owner: A }],
      ]),
    );
  });

  it("do not read the record of an upload that is idle: it promises nothing however it reads", async () => {
    await mkdir(jsonOf(1));
    await writeFile(tmpOf(1), "x");
    await utimes(tmpOf(1), long(), long());
    // Without a file, the record's own time says it.
    await writeFile(jsonOf(2), "{");
    await utimes(jsonOf(2), long(), long());

    expect(await openRests(dir)).toEqual(new Map());
  });
});

describe("the disk of a promise", () => {
  const disk: DiskKey = { dev: 1, type: 0xef53, bsize: 4096, blocks: 1_000_000 };

  it("is the same for a folder of the same device, and of the same file system by statfs (a subvolume, a bind mount)", () => {
    expect(sameDisk(disk, { ...disk, type: 1, bsize: 1, blocks: 1 })).toBe(true);
    expect(sameDisk(disk, { ...disk, dev: 2 })).toBe(true);
    expect(sameDisk(disk, { ...disk, dev: 2, blocks: 999_999 })).toBe(false);
    expect(sameDisk(disk, { ...disk, dev: 2, type: 0x9123683e })).toBe(false);
    expect(sameDisk({ ...disk, blocks: 0 }, { ...disk, dev: 2, blocks: 0 })).toBe(false);
  });

  it("is read once per folder, however many sources name it", async () => {
    let asked = 0;
    const source = () => ({
      dir: () => dir,
      claims: () => {
        asked++;
        return new Map([[path.join(dir, "x"), { bytes: 10 }]]);
      },
    });
    const one = claimRoom(source());
    const two = claimRoom(source());
    try {
      expect(await promisedOn(dir)).toBe(10);
      expect(asked).toBe(1);
    } finally {
      one();
      two();
    }
  });

  it("fails a check when a source cannot be read: no room is let in unknown", async () => {
    const gone = claimRoom({
      dir: () => dir,
      claims: () => Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(promisedOn(dir)).rejects.toMatchObject({ code: "REFUSED", reason: "ROOM_UNKNOWN" });
    } finally {
      gone();
      warn.mockRestore();
    }
  });
});

describe("the claims of restores, conversions and downloads", () => {
  async function claim(name: string, fields: Record<string, unknown>) {
    const disk = await diskKeyOf(dir);
    await writeFile(
      path.join(dir, `claim-${name}.json`),
      JSON.stringify({ bytes: 1000, disk, pid: process.pid, startedAt: Date.now(), ...fields }),
    );
  }
  const uuid = (n: number) => `bbbbbbbb-0000-0000-0000-${String(n).padStart(12, "0")}`;

  it("count what is promised, less what of the file it goes to is written", async () => {
    await claim(uuid(1), {});
    await writeFile(path.join(dir, "copy.tar.gz"), "x".repeat(300));
    await claim(uuid(2), { file: path.join(dir, "copy.tar.gz") });

    const claims = await claimedIn(dir);
    expect([...claims.values()].map((c) => c.bytes).sort((a, b) => a - b)).toEqual([700, 1000]);
  });

  it("count nothing of a process that is gone, or of a claim older than a job may run, and remove them", async () => {
    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    await claim(uuid(1), { pid: ended });
    await claim(uuid(2), { startedAt: Date.now() - 25 * 60 * 60_000 });
    await claim(uuid(3), {});

    expect([...(await claimedIn(dir)).keys()]).toEqual([path.resolve(dir, `claim-${uuid(3)}.json`)]);
    expect(await readdir(dir)).toEqual([`claim-${uuid(3)}.json`]);
  });

  it("are counted by every check of the panel's store, from its data directory", async () => {
    const dataDir = path.join(dir, "run");
    createPanelStore({
      storage: { getUploadDir: () => path.join(dir, "up"), getDataDir: () => dataDir, getBackupDir: () => path.join(dir, "b") },
    });
    await mkdir(path.join(dataDir, ROOM_CLAIMS_FOLDER), { recursive: true });
    const disk = await diskKeyOf(dir);
    await writeFile(
      path.join(dataDir, ROOM_CLAIMS_FOLDER, `claim-${uuid(4)}.json`),
      JSON.stringify({ bytes: 4321, disk, pid: process.pid, startedAt: Date.now() }),
    );

    expect(await promisedOn(dir)).toBeGreaterThanOrEqual(4321);
  });
});
