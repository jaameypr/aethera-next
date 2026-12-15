import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createPanelStore } from "@/host/local";
import { receiveMargin, uploadMaxBytes } from "@/host/limits";
import { ROOM_CLAIMS_FOLDER } from "@/host/paths";
import {
  assertInodesFor,
  claimRoom,
  diskKeyOf,
  inodesPromisedOn,
  promisedBy,
  promisedOn,
  sameDisk,
  type DiskKey,
} from "@/host/local/disk-room";
import { claimedIn, claimRoomFor, clockTicks, clockTicksOf, PROCESS_STARTED_AT, roomClaims } from "@/host/local/room-claims";
import { openRests } from "@/host/local/upload-rests";

/** A rename held until let go: the next one, once `gate` is set. `held` hears that it waits. */
const renames = vi.hoisted(() => ({ gate: null as Promise<void> | null, held: null as (() => void) | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const rename: typeof real.rename = async (from, to) => {
    const gate = renames.gate;
    if (gate) {
      renames.gate = null;
      renames.held?.();
      await gate;
    }
    return real.rename(from, to);
  };
  return { ...real, rename, default: { ...real, rename } };
});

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

  it("refuse a user's claim that would take what they have promised past what one upload may hold", async () => {
    const owner = "65f00000000000000000c0c1";
    const was = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = "1000";
    const counted = claimRoom(roomClaims(() => dir));
    const roomy = { claims: dir, dir, what: "for the test", freeBytes: async () => 2 ** 40 };
    try {
      const first = await claimRoomFor({ ...roomy, bytes: 700, owner });
      await expect(claimRoomFor({ ...roomy, bytes: 400, owner })).rejects.toMatchObject({
        code: "REFUSED",
        reason: "UPLOADS_PROMISED",
      });
      // Refused, it promises nothing; another user's is theirs.
      expect(await promisedBy(owner)).toBe(700);
      expect((await readdir(dir)).filter((name) => name.startsWith("claim-"))).toHaveLength(1);
      const theirs = await claimRoomFor({ ...roomy, bytes: 400, owner: "65f00000000000000000d0d1" });
      await theirs();
      // What is not for a user (a restore) is not held to it.
      const restore = await claimRoomFor({ ...roomy, bytes: 5000 });
      await restore();
      await first();
    } finally {
      counted();
      if (was === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = was;
    }
  });

  it("grow as asked once what more they promise fits, shrink without asking, and stay as they were when refused", async () => {
    const counted = claimRoom(roomClaims(() => dir));
    // Room for 1000 bytes with the margin a disk keeps.
    const freeBytes = async () => receiveMargin(1000) + 1000;
    try {
      const before = await promisedOn(dir);
      const claim = await claimRoomFor({ claims: dir, dir, bytes: 500, what: "for the test", freeBytes });
      expect((await promisedOn(dir)) - before).toBe(500);

      await claim.resize(900);
      expect((await promisedOn(dir)) - before).toBe(900);
      await expect(claim.resize(2000)).rejects.toMatchObject({ code: "REFUSED", reason: "NO_DISK_ROOM" });
      expect((await promisedOn(dir)) - before).toBe(900);
      await claim.resize(100);
      expect((await promisedOn(dir)) - before).toBe(100);

      await claim();
      expect(await promisedOn(dir)).toBe(before);
      // Taken back, it is not written again.
      await claim.resize(50);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      counted();
    }
  });

  it("taken back while they are written again, are gone once the write is done, and are not written after", async () => {
    const counted = claimRoom(roomClaims(() => dir));
    const freeBytes = async () => receiveMargin(1000) + 1000;
    /** Holds the next rename of a claim; says when it waits, and lets it go. */
    const holdRename = () => {
      let goOn!: () => void;
      renames.gate = new Promise<void>((resolve) => (goOn = resolve));
      const waits = new Promise<void>((resolve) => (renames.held = resolve));
      return { waits, goOn: () => goOn() };
    };
    try {
      for (const [to, refused] of [
        [100, false],
        // A growth that is refused puts nothing back once taken back.
        [5000, true],
      ] as const) {
        const claim = await claimRoomFor({ claims: dir, dir, bytes: 500, what: "for the test", freeBytes });
        const rename = holdRename();
        const resizing = claim.resize(to);
        await rename.waits;
        const taking = claim();
        rename.goOn();

        if (refused) await expect(resizing).rejects.toMatchObject({ reason: "NO_DISK_ROOM" });
        else await resizing;
        await taking;
        expect(await readdir(dir), String(to)).toEqual([]);
        await claim.resize(50);
        await claim.resize(5000);
        expect(await readdir(dir), String(to)).toEqual([]);
      }
    } finally {
      renames.gate = null;
      counted();
    }
  });

  it("grow by what of them is not written yet: the bytes of their file count as there", async () => {
    const counted = claimRoom(roomClaims(() => dir));
    const file = path.join(dir, "download");
    const freeBytes = async () => receiveMargin(1000) + 1000;
    try {
      const claim = await claimRoomFor({ claims: dir, dir, bytes: 1000, what: "for the test", freeBytes, file });
      await writeFile(file, "x".repeat(900));
      // 1800 promised, 900 of it written: the rest, 900, fits; a rest of 1100 does not.
      await claim.resize(1800);
      await expect(claim.resize(2000)).rejects.toMatchObject({ reason: "NO_DISK_ROOM" });
      expect((await claimedIn(dir)).get(path.join(path.resolve(dir), (await readdir(dir)).find((n) => n.startsWith("claim-"))!))).toMatchObject({
        bytes: 900,
      });
      await claim();
    } finally {
      counted();
    }
  });

  it("promise the inodes of a restore: counted on the disk, beside the bytes, also where they promise no bytes", async () => {
    const counted = claimRoom(roomClaims(() => dir));
    const freeBytes = async () => 2 ** 40;
    try {
      const before = await inodesPromisedOn(dir);
      const restore = await claimRoomFor({ claims: dir, dir, bytes: 0, inodes: 50, what: "for the test", freeBytes });
      expect((await inodesPromisedOn(dir)) - before).toBe(50);
      // A restore of 10 more fits in what is free with the margin, less those 50; one more inode does not.
      const free = (left: number) => async () => left;
      await assertInodesFor(dir, 10, "for the test", undefined, undefined, free(before + 50 + 10 + 1024));
      await expect(
        assertInodesFor(dir, 10, "for the test", undefined, undefined, free(before + 50 + 10 + 1024 - 1)),
      ).rejects.toMatchObject({ code: "REFUSED", reason: "NO_DISK_ROOM" });
      // The figures go with the refusal for a log (a node's reach the panel's), and nothing that shows or stores it has them.
      const full = await assertInodesFor(dir, 10, "for the test", undefined, undefined, free(before + 5)).catch((e) => e);
      expect(full.room).toEqual({ unit: "inodes", needed: 10 + 1024, free: before + 5, promised: before + 50 });
      expect(JSON.stringify(full)).not.toContain("inodes");
      // Shrunk as it unpacks.
      await restore.resize(0, 20);
      expect((await inodesPromisedOn(dir)) - before).toBe(20);
      await restore();
      expect(await inodesPromisedOn(dir)).toBe(before);
      // A file system that does not count inodes refuses none.
      await assertInodesFor(dir, 10 ** 9, "for the test", undefined, undefined, async () => Infinity);
    } finally {
      counted();
    }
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

describe("the clock ticks of /proc", () => {
  /** An auxiliary vector of these (type, value) pairs and AT_NULL, in words of `word` bytes. */
  function auxv(pairs: Array<[number, number]>, word: 4 | 8, littleEndian: boolean): Uint8Array {
    const all = [...pairs, [0, 0]];
    const view = new DataView(new ArrayBuffer(all.length * 2 * word));
    all.forEach(([type, value], n) => {
      for (const [at, v] of [
        [n * 2 * word, type],
        [(n * 2 + 1) * word, value],
      ]) {
        if (word === 8) view.setBigUint64(at, BigInt(v), littleEndian);
        else view.setUint32(at, v, littleEndian);
      }
    });
    return new Uint8Array(view.buffer);
  }

  it("are read from the auxiliary vector (AT_CLKTCK), of either word size and byte order", () => {
    const pairs: Array<[number, number]> = [
      [6, 4096],
      [17, 250],
      [25, 1234],
    ];
    expect(clockTicksOf(auxv(pairs, 8, true), 8, true)).toBe(250);
    expect(clockTicksOf(auxv(pairs, 4, true), 4, true)).toBe(250);
    expect(clockTicksOf(auxv(pairs, 8, false), 8, false)).toBe(250);
    expect(clockTicksOf(auxv(pairs, 4, false), 4, false)).toBe(250);
  });

  it("are none where the vector says none, or ends first, or says 0", () => {
    expect(clockTicksOf(auxv([[6, 4096]], 8, true), 8, true)).toBeNull();
    expect(clockTicksOf(new Uint8Array(0), 8, true)).toBeNull();
    // AT_NULL ends it: what follows is not read.
    const ended = new Uint8Array([...auxv([], 8, true), ...auxv([[17, 300]], 8, true)]);
    expect(clockTicksOf(ended, 8, true)).toBeNull();
    expect(clockTicksOf(auxv([[17, 0]], 8, true), 8, true)).toBeNull();
  });

  it.runIf(process.platform === "linux")("are what getconf CLK_TCK says, on this system", async () => {
    const said = Number(spawnSync("getconf", ["CLK_TCK"], { encoding: "utf-8" }).stdout.trim());
    expect(await clockTicks()).toBe(said);
  });

  it.runIf(process.platform !== "linux")("are Linux's usual 100 where there is no /proc", async () => {
    expect(await clockTicks()).toBe(100);
  });
});
