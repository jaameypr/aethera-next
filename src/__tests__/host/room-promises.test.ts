import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createPanelStore } from "@/host/local";
import { uploadMaxBytes } from "@/host/limits";
import { ROOM_CLAIMS_FOLDER } from "@/host/paths";
import { claimRoom, diskKeyOf, promisedBy, promisedOn, sameDisk, type DiskKey } from "@/host/local/disk-room";
import { claimedIn, claimRoomFor, PROCESS_STARTED_AT, roomClaims } from "@/host/local/room-claims";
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

  it("count nothing of a claim of this pid made by an earlier process (pid 1 after a container's restart), and remove it", async () => {
    // Made by the process that had this pid before: started earlier.
    await claim(uuid(1), { processStartedAt: PROCESS_STARTED_AT - 60_000, startedAt: Date.now() - 30_000 });
    // The same, written before a claim said when its process started.
    await claim(uuid(2), { startedAt: PROCESS_STARTED_AT - 30_000 });
    // This process's own.
    await claim(uuid(3), { processStartedAt: PROCESS_STARTED_AT });

    expect([...(await claimedIn(dir)).keys()]).toEqual([path.resolve(dir, `claim-${uuid(3)}.json`)]);
    expect(await readdir(dir)).toEqual([`claim-${uuid(3)}.json`]);
  });

  it.runIf(process.platform === "linux")(
    "count nothing of a claim whose pid is another process's now, one started after the claim was made",
    async () => {
      const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      try {
        await vi.waitFor(() => readFile(`/proc/${other.pid}/stat`, "utf-8"));
        // A claim made a minute ago by a process of this pid that is gone since.
        await claim(uuid(1), { pid: other.pid, startedAt: Date.now() - 60_000 });
        // One made by the process that has it now.
        await claim(uuid(2), { pid: other.pid, startedAt: Date.now() });

        expect([...(await claimedIn(dir)).keys()]).toEqual([path.resolve(dir, `claim-${uuid(2)}.json`)]);
        expect(await readdir(dir)).toEqual([`claim-${uuid(2)}.json`]);
      } finally {
        other.kill();
      }
    },
  );

  it("remove a claim left half-written once it is a minute old, and count none", async () => {
    const disk = await diskKeyOf(dir);
    const record = JSON.stringify({ bytes: 1000, disk, pid: process.pid, startedAt: Date.now() });
    await writeFile(path.join(dir, `claim-${uuid(1)}.json.part`), record);
    await writeFile(path.join(dir, `claim-${uuid(2)}.json.part`), record);
    const old = new Date(Date.now() - 2 * 60_000);
    await utimes(path.join(dir, `claim-${uuid(1)}.json.part`), old, old);

    expect(await claimedIn(dir)).toEqual(new Map());
    // One being written now stays.
    expect(await readdir(dir)).toEqual([`claim-${uuid(2)}.json.part`]);
  });

  it("count among what a user has promised, where they are for one (a download)", async () => {
    const owner = "65f00000000000000000c0c0";
    const counted = claimRoom(roomClaims(() => dir));
    try {
      const before = await promisedBy(owner);
      const takeBack = await claimRoomFor({ claims: dir, dir, bytes: 700, what: "for the test", owner, freeBytes: async () => 2 ** 40 });
      expect((await promisedBy(owner)) - before).toBe(700);
      expect(await promisedBy("65f00000000000000000d0d0")).toBe(0);
      await takeBack();
      expect(await promisedBy(owner)).toBe(before);
    } finally {
      counted();
    }
    await expect(claimRoomFor({ claims: dir, dir, bytes: 1, what: "for the test", owner: "../x" })).rejects.toMatchObject({
      code: "INVALID_NAME",
    });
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
