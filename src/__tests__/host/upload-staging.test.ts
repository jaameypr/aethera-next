import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import {
  createPieceUploads,
  openUploadChains,
  PIECE_UPLOAD_FILE,
  PIECE_UPLOAD_FOLDER,
  TooManyUploadsError,
} from "@/host/local/upload-staging";
import { tooLarge, UploadOffsetError } from "@/host/local/staging";
import { claimRoom, openRoomTurns } from "@/host/local/disk-room";
import { claimRoomFor } from "@/host/local/room-claims";
import type { PieceUploadRecord, PieceUploads } from "@/host/types";

// Uploads that arrive in pieces: one record and one file per upload, a cap on
// the uploads a user has open, and pieces that run one after the other.

const A = "64b0f0f0f0f0f0f0f0f0f0a1";
const B = "64b0f0f0f0f0f0f0f0f0f0b2";
const id = (n: number) => `aaaaaaaa-0000-0000-0000-${String(n).padStart(12, "0")}`;
const ID = id(1);
const bytes = (n: number, v = 1) => new Uint8Array(n).fill(v);
const rec: PieceUploadRecord = { target: { kind: "server", id: "s1" }, purpose: "world", size: 100 };
const limits = { max: 1000, maxOpen: 3, idleMs: 60_000, alsoOpen: () => [] as string[] };

let dir: string;
let store: PieceUploads;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-pieces-"));
  store = createPieceUploads(() => dir);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const tmpOf = (owner: string, uploadId: string) => path.join(dir, `upload-${owner}-${uploadId}.tmp`);
const jsonOf = (owner: string, uploadId: string) => path.join(dir, `upload-${owner}-${uploadId}.json`);

/** The chains drop their entry a moment after the last call ends. */
const idle = () => new Promise((resolve) => setImmediate(resolve));

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe("piece uploads", () => {
  it("names its folder and its files", () => {
    expect(PIECE_UPLOAD_FOLDER).toBe(".uploads-in-pieces");
    expect(PIECE_UPLOAD_FILE.test(`upload-${A}-${ID}.tmp`)).toBe(true);
    expect(PIECE_UPLOAD_FILE.test(`upload-${A}-${ID.toUpperCase()}.tmp`)).toBe(false);
    expect(PIECE_UPLOAD_FILE.test(`upload-${A.toUpperCase()}-${ID}.tmp`)).toBe(false);
    expect(PIECE_UPLOAD_FILE.test(`upload-${A}-${ID}.json`)).toBe(false);
    expect(store.fileName(A, ID)).toBe(`upload-${A}-${ID}.tmp`);
  });

  it("fixes target, purpose and size with the first piece and refuses another", async () => {
    expect(await store.append(A, ID, 0, bytes(10), rec, limits)).toBe(10);
    expect(await store.get(A, ID)).toEqual({ ...rec, arrived: 10 });
    expect(await store.append(A, ID, 10, bytes(5), rec, limits)).toBe(15);

    for (const other of [
      { ...rec, target: { ...rec.target, kind: "node" } },
      { ...rec, target: { ...rec.target, id: "s2" } },
      { ...rec, purpose: "mods" },
      { ...rec, size: 99 },
    ]) {
      expect(await codeOf(store.append(A, ID, 15, bytes(1), other, limits))).toBe("REFUSED");
      expect(await codeOf(store.append(A, ID, 0, bytes(1), other, limits))).toBe("REFUSED");
    }
    expect((await store.get(A, ID))!.arrived).toBe(15);
  });

  it("appends two pieces sent at the same offset at once only once; the other is answered with the size", async () => {
    await store.append(A, ID, 0, bytes(10), rec, limits);
    const [a, b] = await Promise.allSettled([
      store.append(A, ID, 10, bytes(5), rec, limits),
      store.append(A, ID, 10, bytes(5), rec, limits),
    ]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    const failed = (b.status === "rejected" ? b : (a as PromiseRejectedResult)).reason;
    expect(failed).toBeInstanceOf(UploadOffsetError);
    expect(failed.size).toBe(15);
    expect((await store.get(A, ID))!.arrived).toBe(15);
  });

  it("refuses a fourth open upload of a user, also when four first pieces come at once", async () => {
    for (const n of [1, 2, 3]) await store.append(A, id(n), 0, bytes(1), rec, limits);
    await expect(store.append(A, id(4), 0, bytes(1), rec, limits)).rejects.toBeInstanceOf(TooManyUploadsError);
    await expect(store.append(A, id(4), 0, bytes(1), rec, limits)).rejects.toThrow(
      "You have 3 uploads open already; wait until one has finished",
    );
    expect(await store.get(A, id(4))).toBeNull();
    // An upload that is open goes on, and another user is not held back.
    expect(await store.append(A, id(1), 1, bytes(1), rec, limits)).toBe(2);
    expect(await store.append(B, id(4), 0, bytes(1), rec, limits)).toBe(1);

    const results = await Promise.allSettled(
      [11, 12, 13, 14].map((n) => store.append(B, id(n), 0, bytes(1), rec, limits)),
    );
    // B had one open already: two more fit.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(2);
    await idle();
    expect(openUploadChains()).toBe(0);
  });

  it("lets four first pieces at once pass only three", async () => {
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map((n) => store.append(A, id(n), 0, bytes(1), rec, limits)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(TooManyUploadsError);
  });

  it("counts an upload whose last piece is older than idleMs no longer, and one handing over (alsoOpen) still", async () => {
    for (const n of [1, 2, 3]) await store.append(A, id(n), 0, bytes(1), rec, limits);
    const long = new Date(Date.now() - 120_000);
    await utimes(tmpOf(A, id(1)), long, long);
    expect(await store.append(A, id(4), 0, bytes(1), rec, limits)).toBe(1);

    // id(2) and id(3) and id(4) are fresh: three. A hand-over makes four.
    await expect(
      store.append(A, id(5), 0, bytes(1), rec, { ...limits, alsoOpen: () => [id(1)] }),
    ).rejects.toBeInstanceOf(TooManyUploadsError);
    // An id counted in both places counts once.
    await utimes(tmpOf(A, id(2)), long, long);
    await utimes(tmpOf(A, id(3)), long, long);
    expect(await store.append(A, id(5), 0, bytes(1), rec, { ...limits, alsoOpen: () => [id(2), id(2)] })).toBe(1);
  });

  it("admits the finish of an upload that is not open only while the owner has room", async () => {
    for (const n of [1, 2, 3, 4]) await store.append(A, id(n), 0, bytes(2), rec, { ...limits, maxOpen: 9 });
    const long = new Date(Date.now() - 120_000);
    await utimes(tmpOf(A, id(1)), long, long);
    const started: string[] = [];
    const start = (n: number) => async () => {
      started.push(id(n));
      return n;
    };

    // 2, 3 and 4 are open: the idle upload is not let in, the open one is.
    await expect(store.admit(A, id(1), limits, start(1))).rejects.toBeInstanceOf(TooManyUploadsError);
    expect(await store.admit(A, id(2), limits, start(2))).toBe(2);
    // One that hands over counts as open, also for itself.
    expect(await store.admit(A, id(1), { ...limits, alsoOpen: () => [id(1)] }, start(1))).toBe(1);
    expect(started).toEqual([id(2), id(1)]);
    await idle();
    expect(openUploadChains()).toBe(0);
  });

  it("counts what a finish started while a piece waited for the owner's turn", async () => {
    for (const n of [1, 2, 3]) await store.append(A, id(n), 0, bytes(2), rec, { ...limits, maxOpen: 9 });
    const long = new Date(Date.now() - 120_000);
    await utimes(tmpOf(A, id(1)), long, long);
    await utimes(tmpOf(A, id(2)), long, long);
    const handingOver: string[] = [];
    const now = { ...limits, maxOpen: 2, alsoOpen: () => handingOver };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    // The finish of 1 holds the owner's turn; the stale upload 2 comes back meanwhile.
    const finish = store.admit(A, id(1), now, async () => {
      await gate;
      handingOver.push(id(1));
    });
    const resumed = store.append(A, id(2), 2, bytes(1), rec, now);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await finish;

    // 3 is open, 1 hands over: there is no room for 2.
    await expect(resumed).rejects.toBeInstanceOf(TooManyUploadsError);
    expect((await store.get(A, id(2)))!.arrived).toBe(2);
  });

  it("refuses a first piece, and a stale upload coming back, when the disk cannot take the rest with room to spare", async () => {
    const margin = 256 * 1024 * 1024;
    let free = 0;
    const asked: string[] = [];
    const roomy = createPieceUploads(() => dir, {
      freeBytes: async (where) => {
        asked.push(where);
        return free;
      },
    });

    // The whole declared size (100) is to come.
    free = 100 + margin - 1;
    // Silenced to the end of the test: the second refusal below is logged as well.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const refused = roomy.append(A, ID, 0, bytes(10), rec, limits);
    // A refusal as any other of the host's, named for the page that says it.
    await expect(refused).rejects.toMatchObject({ code: "REFUSED", reason: "NO_DISK_ROOM" });
    // How much the panel's disk holds is not the user's to know: the numbers go to the log.
    await expect(refused).rejects.toThrow(/^Not enough free space for this upload$/);
    const figures = await refused.catch((err) => err);
    expect(figures.room).toEqual({ unit: "bytes", needed: 100 + margin, free: 100 + margin - 1, promised: 0 });
    expect(JSON.stringify(figures)).not.toMatch(/needed|room/);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Not enough free space for this upload: 257 MiB needed \(with room to spare\), 256 MiB free/),
    );
    expect(await readdir(dir)).toEqual([]);
    free = 100 + margin;
    expect(await roomy.append(A, ID, 0, bytes(10), rec, limits)).toBe(10);
    expect(asked).toEqual([dir, dir]);

    // A piece of an upload that is open is not asked about.
    free = 0;
    expect(await roomy.append(A, ID, 10, bytes(10), rec, limits)).toBe(20);
    expect(asked).toHaveLength(2);

    // Idle for long, it comes back only where the rest (80) fits.
    const long = new Date(Date.now() - 120_000);
    await utimes(tmpOf(A, ID), long, long);
    free = 80 + margin - 1;
    expect(await codeOf(roomy.append(A, ID, 20, bytes(10), rec, limits))).toBe("REFUSED");
    expect((await roomy.get(A, ID))!.arrived).toBe(20);
    free = 80 + margin;
    expect(await roomy.append(A, ID, 20, bytes(10), rec, limits)).toBe(30);
  });

  it("counts the rest of every open upload on the disk, every user's, before it lets another in", async () => {
    const margin = 256 * 1024 * 1024;
    // Room for one upload of 100 and 50 bytes more.
    const roomy = createPieceUploads(() => dir, { freeBytes: async () => 100 + margin + 50 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await roomy.append(A, id(1), 0, bytes(10), rec, limits)).toBe(10);
      // A's upload has 90 to come: another of 100 (B's, or A's own) does not fit beside it.
      await expect(roomy.append(B, id(2), 0, bytes(10), rec, limits)).rejects.toMatchObject({
        code: "REFUSED",
        reason: "NO_DISK_ROOM",
      });
      await expect(roomy.append(A, id(3), 0, bytes(10), rec, limits)).rejects.toMatchObject({ reason: "NO_DISK_ROOM" });
      expect(await roomy.get(B, id(2))).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/1 MiB of it promised to uploads and jobs under way/));

      // Its own rest is not counted twice: it goes on, and once 50 of it
      // have arrived, 40 are left to come and the other fits.
      expect(await roomy.append(A, id(1), 10, bytes(40), rec, limits)).toBe(50);
      expect(await roomy.append(B, id(2), 0, bytes(10), rec, limits)).toBe(10);
      // Now both have their rests promised: 50 and 90; 10 bytes are left above the margin.
      expect(await roomy.append(B, id(4), 0, bytes(1), { ...rec, size: 10 }, limits)).toBe(1);
      await roomy.remove(B, id(4));
      await expect(roomy.append(B, id(4), 0, bytes(1), { ...rec, size: 11 }, limits)).rejects.toMatchObject({
        reason: "NO_DISK_ROOM",
      });

      // One idle for longer than an upload stays open promises nothing; when
      // it comes back it is asked again, against the others' rests.
      const long = new Date(Date.now() - 31 * 60_000);
      await utimes(tmpOf(A, id(1)), long, long);
      await utimes(jsonOf(A, id(1)), long, long);
      expect(await roomy.append(A, id(5), 0, bytes(1), { ...rec, size: 60 }, limits)).toBe(1);
      await expect(roomy.append(A, id(1), 50, bytes(10), rec, limits)).rejects.toMatchObject({ reason: "NO_DISK_ROOM" });
      expect((await roomy.get(A, id(1)))!.arrived).toBe(50);
    } finally {
      warn.mockRestore();
    }
  });

  it("counts the uploads of another folder on the same disk, and of no folder on another", async () => {
    const margin = 256 * 1024 * 1024;
    const other = path.join(dir, "packs");
    const free = async () => 100 + margin + 50;
    const uploads = createPieceUploads(() => dir, { freeBytes: free });
    const packs = createPieceUploads(() => other, { freeBytes: free });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await packs.append(A, id(1), 0, bytes(10), rec, limits)).toBe(10);
      await expect(uploads.append(B, id(2), 0, bytes(10), rec, limits)).rejects.toMatchObject({
        reason: "NO_DISK_ROOM",
      });
      // Gone, it promises nothing.
      await packs.remove(A, id(1));
      expect(await uploads.append(B, id(2), 0, bytes(10), rec, limits)).toBe(10);
    } finally {
      warn.mockRestore();
    }
  });

  it("caps what one user has promised and not sent at the most one upload may hold, so another user's upload still goes", async () => {
    const margin = 256 * 1024 * 1024;
    const before = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = "1000";
    // Room for two uploads of 900 above the margin.
    const free = async () => 1800 + margin;
    const roomy = createPieceUploads(() => dir, { freeBytes: free });
    const packs = createPieceUploads(() => path.join(dir, "packs"), { freeBytes: free });
    const big = { ...rec, size: 900 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // A promises 899 more.
      expect(await roomy.append(A, id(1), 0, bytes(1), big, limits)).toBe(1);
      // A second of A's would make it 1798: past what one upload may hold.
      const refused = roomy.append(A, id(2), 0, bytes(1), big, limits);
      await expect(refused).rejects.toMatchObject({ code: "REFUSED", reason: "UPLOADS_PROMISED", limit: 1000 });
      expect(await roomy.get(A, id(2))).toBeNull();
      // In another store as well: what A promised is counted across them.
      await expect(packs.append(A, id(3), 0, bytes(1), { ...rec, size: 200 }, limits)).rejects.toMatchObject({
        reason: "UPLOADS_PROMISED",
      });
      // B's goes: A holds no more of the disk than one upload's worth.
      expect(await roomy.append(B, id(4), 0, bytes(1), big, limits)).toBe(1);

      // One that was idle comes back only within the cap.
      const long = new Date(Date.now() - 31 * 60_000);
      await utimes(tmpOf(A, id(1)), long, long);
      await utimes(jsonOf(A, id(1)), long, long);
      expect(await packs.append(A, id(5), 0, bytes(1), { ...rec, size: 200 }, limits)).toBe(1);
      await expect(roomy.append(A, id(1), 1, bytes(1), big, limits)).rejects.toMatchObject({ reason: "UPLOADS_PROMISED" });
      expect((await roomy.get(A, id(1)))!.arrived).toBe(1);
      // Refused, it is idle as it was: it promises nothing.
      expect((await stat(tmpOf(A, id(1)))).mtimeMs).toBeLessThan(Date.now() - 30 * 60_000);
    } finally {
      warn.mockRestore();
      if (before === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = before;
    }
  });

  it("refuses a first piece while a restore, a conversion or a download claims the room, and lets it in once that is taken back", async () => {
    const margin = 256 * 1024 * 1024;
    const claims = path.join(dir, "claims");
    // What a restore unpacks, claimed on this disk (in this process here; the worker writes the same file).
    const takeBack = await claimRoomFor({ claims, dir, bytes: 500, what: "for the test", freeBytes: async () => 10_000 + margin });
    const roomy = createPieceUploads(() => dir, { freeBytes: async () => 500 + 100 + margin - 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(roomy.append(A, id(1), 0, bytes(1), rec, limits)).rejects.toMatchObject({ reason: "NO_DISK_ROOM" });
      await takeBack();
      expect(await readdir(claims)).toEqual([]);
      expect(await roomy.append(A, id(1), 0, bytes(1), rec, limits)).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("reads what is promised once for each first piece, for the user's share and the disk's room alike", async () => {
    let reads = 0;
    const counted = claimRoom({
      dir: () => path.join(dir, "elsewhere"),
      claims: () => {
        reads++;
        return new Map();
      },
    });
    try {
      const roomy = createPieceUploads(() => dir, { freeBytes: async () => 2 ** 40 });
      expect(await roomy.append(A, id(1), 0, bytes(1), rec, limits)).toBe(1);
      expect(reads).toBe(1);
    } finally {
      counted();
    }
  });

  it("lets two first pieces at once in on the same free space only once", async () => {
    const margin = 256 * 1024 * 1024;
    const roomy = createPieceUploads(() => dir, { freeBytes: async () => 100 + margin + 50 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const results = await Promise.allSettled([
        roomy.append(A, id(1), 0, bytes(10), rec, limits),
        roomy.append(B, id(2), 0, bytes(10), rec, limits),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(failed.reason).toMatchObject({ reason: "NO_DISK_ROOM" });
      await idle();
      expect(openUploadChains()).toBe(0);
      expect(openRoomTurns()).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("names the most an upload may hold as a size, with the limit for the page", () => {
    expect(tooLarge(150 * 1024 * 1024)).toMatchObject({
      code: "TOO_LARGE",
      message: "An upload may be at most 150 MiB",
      limit: 150 * 1024 * 1024,
    });
    expect(tooLarge(20 * 1024 * 1024 * 1024).message).toBe("An upload may be at most 20 GiB");
  });

  it("refuses a piece beyond the declared size, and a declared size beyond max", async () => {
    await store.append(A, ID, 0, bytes(98), rec, limits);
    expect(await codeOf(store.append(A, ID, 98, bytes(3), rec, limits))).toBe("TOO_LARGE");
    expect((await store.get(A, ID))!.arrived).toBe(98);
    expect(await store.append(A, ID, 98, bytes(2), rec, limits)).toBe(100);

    const big = { ...rec, size: 1001 };
    expect(await codeOf(store.append(A, id(2), 0, bytes(1), big, limits))).toBe("TOO_LARGE");
    expect(await store.get(A, id(2))).toBeNull();
    expect(await codeOf(store.append(A, id(3), 0, bytes(101), rec, limits))).toBe("TOO_LARGE");
    expect(await store.get(A, id(3))).toBeNull();
    expect((await readdir(dir)).filter((n) => n.includes(id(2)) || n.includes(id(3)))).toEqual([]);
  });

  it("keeps another user's upload under the same id apart", async () => {
    await store.append(A, ID, 0, bytes(10), rec, limits);
    await store.append(B, ID, 0, bytes(4), { ...rec, purpose: "mods" }, limits);
    expect(await store.get(A, ID)).toEqual({ ...rec, arrived: 10 });
    expect(await store.get(B, ID)).toEqual({ ...rec, purpose: "mods", arrived: 4 });
    expect(await store.get(B, id(9))).toBeNull();
    expect(await codeOf(store.append(B, ID, 10, bytes(1), rec, limits))).toBe("REFUSED");
  });

  it("refuses a piece after the first for an upload that is not there, and ids that are not plain", async () => {
    expect(await codeOf(store.append(A, ID, 5, bytes(1), rec, limits))).toBe("NOT_FOUND");
    expect(await store.get(A, ID)).toBeNull();
    expect(await codeOf(store.append(A, ID.toUpperCase(), 0, bytes(1), rec, limits))).toBe("INVALID_NAME");
    expect(await codeOf(store.append(A, "../x", 0, bytes(1), rec, limits))).toBe("INVALID_NAME");
    expect(await codeOf(store.append("A/..", ID, 0, bytes(1), rec, limits))).toBe("INVALID_NAME");
    expect(await codeOf(store.append(A.toUpperCase(), ID, 0, bytes(1), rec, limits))).toBe("INVALID_NAME");
    expect(await codeOf(store.append(A, ID, -1, bytes(1), rec, limits))).toBe("INVALID_NAME");
    expect(await store.get(A, ID.toUpperCase())).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it("leaves no record behind when the first piece fails, and a failing call does not break the chains", async () => {
    expect(await codeOf(store.append(A, ID, 0, bytes(1), { ...rec, size: -1 }, limits))).toBeDefined();
    expect(await readdir(dir)).toEqual([]);
    expect(await store.append(A, ID, 0, bytes(1), rec, limits)).toBe(1);
    await idle();
    expect(openUploadChains()).toBe(0);
  });

  it("writes the record whole: no temporary file stays, and a record that does not parse is no upload", async () => {
    await store.append(A, ID, 0, bytes(3), rec, limits);
    expect(JSON.parse(await readFile(jsonOf(A, ID), "utf-8"))).toEqual(rec);
    expect((await readdir(dir)).sort()).toEqual([`upload-${A}-${ID}.json`, `upload-${A}-${ID}.tmp`]);

    for (const text of ["{\"target\":{\"kind\":\"server\"", "null", JSON.stringify({ ...rec, size: "100" }), JSON.stringify({ ...rec, target: 1 })]) {
      await writeFile(jsonOf(A, ID), text);
      expect(await store.get(A, ID)).toBeNull();
      expect(await codeOf(store.append(A, ID, 3, bytes(1), rec, limits))).toBe("NOT_FOUND");
      // The file of that upload is there: the record is not replaced.
      expect(await codeOf(store.append(A, ID, 0, bytes(1), rec, limits))).toBe("REFUSED");
    }
    // Without a file, the broken record is replaced by a new upload.
    await rm(tmpOf(A, ID));
    expect(await store.append(A, ID, 0, bytes(2), rec, limits)).toBe(2);
    expect(await store.get(A, ID)).toEqual({ ...rec, arrived: 2 });
  });

  it("opens, names and removes what arrived", async () => {
    await store.append(A, ID, 0, bytes(4, 7), rec, limits);
    const chunks: Uint8Array[] = [];
    const reader = (await store.open(A, ID)).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes(4, 7)));
    expect(await codeOf(store.open(B, ID))).toBe("NOT_FOUND");

    await store.remove(A, ID);
    await store.remove(A, ID);
    expect(await store.get(A, ID)).toBeNull();
    expect(await readdir(dir)).toEqual([]);
    expect(await codeOf(store.append(A, ID, 4, bytes(1), rec, limits))).toBe("NOT_FOUND");
    await idle();
    expect(openUploadChains()).toBe(0);
  });

  it("sweeps a pair only when both files are old, and lone old files", async () => {
    const day = 24 * 3600_000;
    const old = new Date(Date.now() - 2 * day);
    const set = (f: string, t: Date) => utimes(f, t, t);
    const now = new Date();
    for (const n of [1, 2, 3, 4, 5]) await store.append(A, id(n), 0, bytes(1), rec, { ...limits, maxOpen: 9 });
    // 1: both old. 2: only the file old. 3: only the record old. 4: both new.
    await set(tmpOf(A, id(1)), old);
    await set(jsonOf(A, id(1)), old);
    await set(tmpOf(A, id(2)), old);
    await set(jsonOf(A, id(2)), now);
    await set(tmpOf(A, id(3)), now);
    await set(jsonOf(A, id(3)), old);
    // 5: a lone old file and a lone old record of other uploads.
    await rm(jsonOf(A, id(5)));
    await set(tmpOf(A, id(5)), old);
    await writeFile(jsonOf(B, id(6)), JSON.stringify(rec));
    await set(jsonOf(B, id(6)), old);
    await writeFile(path.join(dir, "other.txt"), "x");
    await set(path.join(dir, "other.txt"), old);

    expect(await store.sweepStaged(day)).toBe(4);
    expect((await readdir(dir)).sort()).toEqual(
      [
        "other.txt",
        `upload-${A}-${id(2)}.json`,
        `upload-${A}-${id(2)}.tmp`,
        `upload-${A}-${id(3)}.json`,
        `upload-${A}-${id(3)}.tmp`,
        `upload-${A}-${id(4)}.json`,
        `upload-${A}-${id(4)}.tmp`,
      ].sort(),
    );
    expect((await stat(dir)).isDirectory()).toBe(true);
  });

  it("counts a resumed upload that was idle longer than idleMs, at any offset", async () => {
    const long = new Date(Date.now() - 120_000);
    for (const n of [1, 2, 3, 4]) await store.append(A, id(n), 0, bytes(2), rec, { ...limits, maxOpen: 9 });
    await utimes(tmpOf(A, id(1)), long, long);
    // 2, 3 and 4 are open: the stale upload cannot come back, at 0 or where it stands.
    await expect(store.append(A, id(1), 2, bytes(1), rec, limits)).rejects.toBeInstanceOf(TooManyUploadsError);
    await expect(store.append(A, id(1), 0, bytes(1), rec, limits)).rejects.toBeInstanceOf(TooManyUploadsError);
    expect((await store.get(A, id(1)))!.arrived).toBe(2);
    // With room (one of the others idle too) it is accepted and open again.
    await utimes(tmpOf(A, id(2)), long, long);
    expect(await store.append(A, id(1), 2, bytes(1), rec, limits)).toBe(3);
    // Open now: it goes on although the owner is at the cap.
    expect(await store.append(A, id(1), 3, bytes(1), rec, limits)).toBe(4);
    // A handing-over upload goes on too.
    await utimes(tmpOf(A, id(3)), long, long);
    expect(await store.append(A, id(3), 2, bytes(1), rec, { ...limits, alsoOpen: () => [id(3)] })).toBe(3);
    await idle();
    expect(openUploadChains()).toBe(0);
  });

  it("accepts an offset 0 restart of an upload open now while the owner is at the cap", async () => {
    for (const n of [1, 2, 3]) await store.append(A, id(n), 0, bytes(4), rec, limits);
    expect(await store.append(A, id(2), 0, bytes(1), rec, limits)).toBe(1);
  });

  it("says arrived 0 for a record without a file", async () => {
    await store.append(A, ID, 0, bytes(3), rec, limits);
    await rm(tmpOf(A, ID));
    expect(await store.get(A, ID)).toEqual({ ...rec, arrived: 0 });
  });

  it("lists every upload of a user, open or idle, by its declared size; one without a readable record by what arrived", async () => {
    expect(await store.list(A)).toEqual([]);
    await store.append(A, id(1), 0, bytes(10), rec, limits);
    await store.append(A, id(2), 0, bytes(4), { ...rec, size: 40 }, limits);
    await store.append(B, id(3), 0, bytes(4), rec, limits);
    // Idle for long: still the user's.
    const long = new Date(Date.now() - 3600_000);
    await utimes(tmpOf(A, id(1)), long, long);
    // A file whose record is not there, and a record whose file is not.
    await writeFile(tmpOf(A, id(4)), bytes(7));
    await store.append(A, id(5), 0, bytes(1), { ...rec, size: 50 }, limits);
    await rm(tmpOf(A, id(5)));
    // A record that does not parse.
    await writeFile(tmpOf(A, id(6)), bytes(3));
    await writeFile(jsonOf(A, id(6)), "{");

    const listed = (await store.list(A)).sort((x, y) => x.uploadId.localeCompare(y.uploadId));

    expect(listed).toEqual([
      { uploadId: id(1), size: 100 },
      { uploadId: id(2), size: 40 },
      { uploadId: id(4), size: 7 },
      { uploadId: id(5), size: 50 },
      { uploadId: id(6), size: 3 },
    ]);
    expect(await store.list(B)).toEqual([{ uploadId: id(3), size: 100 }]);
    await expect(store.list("../x")).rejects.toMatchObject({ code: "INVALID_NAME" });
  });

  it("lists nothing when its folder is not there", async () => {
    const none = createPieceUploads(() => path.join(dir, "missing"));
    expect(await none.list(A)).toEqual([]);
  });

  it("sweeps a stale record under construction", async () => {
    const part = path.join(dir, `upload-${A}-${ID}.json.part`);
    await writeFile(part, "{");
    const old = new Date(Date.now() - 2 * 24 * 3600_000);
    await utimes(part, old, old);
    expect(await store.sweepStaged(24 * 3600_000)).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });
});
