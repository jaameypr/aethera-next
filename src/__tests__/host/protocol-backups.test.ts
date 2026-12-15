import { describe, it, expect } from "vitest";
import {
  ANSWER_MAX_BYTES,
  BACKUP_JOB_ORDER_TIMEOUT_MS,
  ORDER_RESULTS,
  ORDER_TYPES,
  TRANSFER_ORDER_TIMEOUT_MS,
  answerMaxBytes,
  orderTimeoutMs,
  parseStreamPush,
} from "@/host/protocol/messages";
import {
  parseArchiveSize,
  parseBackupArchive,
  parseBackupContents,
  parseBackupJobResult,
  parseRunningJobs,
  RUNNING_JOBS_MAX,
} from "@/host/protocol/results";
import { ANALYSE_MAX_NAMES } from "@/host/limits";

// What a runner answers about backups is untrusted in the panel: the shape,
// every length and count, and nothing the panel did not ask for. Anything
// else fails the order.

const SERVER = "0123456789abcdef01234567";

const contents = (over: Record<string, unknown> = {}) => ({
  components: { world: ["world/level.dat"], config: ["server.properties"], mods: [], plugins: [], datapacks: [] },
  truncated: false,
  totalFiles: 2,
  totalSize: 10,
  ...over,
});

describe("the backup orders", () => {
  it("are on the fixed list, each with a parser for its answer", () => {
    for (const type of [
      "backups.create",
      "backups.restore",
      "backups.remove",
      "backups.analyse",
      "backups.size",
      "backups.send",
      "backups.receive",
      "backups.runJob",
      "backups.running",
      "backups.progress",
    ] as const) {
      expect(ORDER_TYPES).toContain(type);
      expect(typeof ORDER_RESULTS[type]).toBe("function");
    }
  });

  it("let an analysis be as large as a large answer, and keep the rest small", () => {
    expect(answerMaxBytes("backups.analyse")).toBe(ANSWER_MAX_BYTES);
    expect(answerMaxBytes("backups.size")).toBe(64 * 1024);
  });

  it("wait for a job as long as a job may take, and for a transfer as long as one may take", () => {
    expect(BACKUP_JOB_ORDER_TIMEOUT_MS).toBe(24 * 60 * 60_000);
    for (const type of ["backups.runJob", "backups.create", "backups.restore"] as const) {
      expect(orderTimeoutMs(type, {})).toBe(BACKUP_JOB_ORDER_TIMEOUT_MS);
    }
    expect(orderTimeoutMs("backups.send", {})).toBe(TRANSFER_ORDER_TIMEOUT_MS);
    expect(orderTimeoutMs("backups.receive", {})).toBe(TRANSFER_ORDER_TIMEOUT_MS);
    expect(orderTimeoutMs("backups.analyse", {})).toBe(30 * 60_000);
    expect(orderTimeoutMs("backups.remove", {})).toBe(2 * 60_000);
    expect(orderTimeoutMs("backups.size", {})).toBe(2 * 60_000);
    // A page waits for it, and the runner has it in memory.
    expect(orderTimeoutMs("backups.progress", {})).toBeLessThanOrEqual(5_000);
    expect(answerMaxBytes("backups.progress")).toBe(64 * 1024);
  });
});

describe("how far a restore a runner still runs is", () => {
  const parse = ORDER_RESULTS["backups.progress"];

  it("is a percent and a text, none yet, or no restore at all", () => {
    expect(parse(null)).toBeNull();
    expect(parse({ progress: null })).toEqual({ progress: null });
    expect(parse({ progress: { percent: 12.5, message: "Extracting\u0007 world" } })).toEqual({
      progress: { percent: 12.5, message: "Extracting? world" },
    });
  });

  it.each([
    ["nothing", undefined],
    ["a field more", { progress: null, server: SERVER }],
    ["no progress", {}],
    ["a percent over 100", { progress: { percent: 101, message: "x" } }],
    ["a percent that is a text", { progress: { percent: "50", message: "x" } }],
    ["a text of 201 characters", { progress: { percent: 1, message: "x".repeat(201) } }],
    ["a field more in the progress", { progress: { percent: 1, message: "x", path: "/x" } }],
  ])("is refused with %s", (_what, value) => {
    expect(() => parse(value)).toThrow();
  });
});

describe("an archive a runner reports", () => {
  it("is taken with its location and size", () => {
    const archive = { location: `${SERVER}/a.tar.gz`, size: 12 };
    expect(parseBackupArchive(archive)).toEqual(archive);
    expect(ORDER_RESULTS["backups.create"](archive)).toEqual(archive);
    expect(ORDER_RESULTS["backups.receive"](archive)).toEqual(archive);
  });

  it.each([
    ["a field more", { location: `${SERVER}/a.tar.gz`, size: 1, path: "/x" }],
    ["a negative size", { location: `${SERVER}/a.tar.gz`, size: -1 }],
    ["a size that is not whole", { location: `${SERVER}/a.tar.gz`, size: 1.5 }],
    ["a location of 513 characters", { location: "x".repeat(513), size: 1 }],
    ["a location with a NUL", { location: `${SERVER}/a\u0000.tar.gz`, size: 1 }],
    ["no location", { size: 1 }],
  ])("is refused with %s", (_what, value) => {
    expect(() => parseBackupArchive(value)).toThrow();
  });

  it("has a size, or none when it is not there", () => {
    expect(parseArchiveSize(5)).toBe(5);
    expect(parseArchiveSize(null)).toBeNull();
    expect(ORDER_RESULTS["backups.size"](null)).toBeNull();
    expect(() => parseArchiveSize(-1)).toThrow();
    expect(() => parseArchiveSize("5")).toThrow();
  });
});

describe("what a runner finds in an archive", () => {
  it("is taken as it is", () => {
    expect(parseBackupContents(contents())).toEqual(contents());
    expect(ORDER_RESULTS["backups.analyse"](contents())).toEqual(contents());
  });

  it("is refused when its names are more than an analysis lists", () => {
    const many = Array.from({ length: ANALYSE_MAX_NAMES + 1 }, (_, i) => `world/r${i}`);
    expect(() =>
      parseBackupContents(contents({ components: { world: many, config: [], mods: [], plugins: [], datapacks: [] } })),
    ).toThrow();
    const half = Array.from({ length: ANALYSE_MAX_NAMES / 2 + 1 }, (_, i) => `x${i}`);
    expect(() =>
      parseBackupContents(contents({ components: { world: half, config: half, mods: [], plugins: [], datapacks: [] } })),
    ).toThrow();
  });

  it.each([
    ["a component more", contents({ components: { world: [], config: [], mods: [], plugins: [], datapacks: [], x: [] } })],
    ["a component missing", contents({ components: { world: [], config: [], mods: [], plugins: [] } })],
    ["a name with a NUL", contents({ components: { world: ["a\u0000b"], config: [], mods: [], plugins: [], datapacks: [] } })],
    ["an empty name", contents({ components: { world: [""], config: [], mods: [], plugins: [], datapacks: [] } })],
    ["a name of 4097 characters", contents({ components: { world: ["x".repeat(4097)], config: [], mods: [], plugins: [], datapacks: [] } })],
    ["a cut mark that is not true or false", contents({ truncated: "yes" })],
    ["a negative total", contents({ totalFiles: -1 })],
    ["a field more", { ...contents(), path: "/x" }],
  ])("is refused with %s", (_what, value) => {
    expect(() => parseBackupContents(value)).toThrow();
  });
});

describe("the result of a backup job on a runner", () => {
  it("is an archive for a create, and nothing more for a restore", () => {
    const made = { type: "backup:create", location: `${SERVER}/a.tar.gz`, size: 3 };
    expect(parseBackupJobResult(made)).toEqual(made);
    expect(ORDER_RESULTS["backups.runJob"]({ type: "backup:restore" })).toEqual({ type: "backup:restore" });
  });

  it.each([
    ["an import, which never runs on a node", { type: "backup:import", location: "imports/a.tar.gz", size: 1, storedFilename: "a.tar.gz", components: [] }],
    ["a restore with fields", { type: "backup:restore", location: "x" }],
    ["a create without a size", { type: "backup:create", location: `${SERVER}/a.tar.gz` }],
    ["no type", { location: `${SERVER}/a.tar.gz`, size: 1 }],
  ])("is refused when it is %s", (_what, value) => {
    expect(() => parseBackupJobResult(value)).toThrow();
  });

  it("carries the SHA-256 of the archive a create made, where the runner says it", () => {
    const made = { type: "backup:create", location: `${SERVER}/a.tar.gz`, size: 3, sha256: "0a".repeat(32) };
    expect(parseBackupJobResult(made)).toEqual(made);
    expect(ORDER_RESULTS["backups.runJob"](made)).toEqual(made);
  });

  it.each([
    ["in capitals", "0A".repeat(32)],
    ["too short", "0a".repeat(31)],
    ["too long", "0a".repeat(33)],
    ["not hex", "zz".repeat(32)],
    ["a number", 7],
    ["null", null],
    ["empty", ""],
  ])("is refused with a SHA-256 %s", (_what, sha256) => {
    expect(() => parseBackupJobResult({ type: "backup:create", location: `${SERVER}/a.tar.gz`, size: 3, sha256 })).toThrow();
  });

  it("takes no SHA-256 with a restore", () => {
    expect(() => parseBackupJobResult({ type: "backup:restore", sha256: "0a".repeat(32) })).toThrow();
  });
});

describe("the backup jobs a runner says it has under way", () => {
  it("are server ids, per kind", () => {
    expect(parseRunningJobs({ restores: [SERVER], creates: [] })).toEqual({ restores: [SERVER], creates: [] });
  });

  it("are refused when anything else is in them", () => {
    expect(() => parseRunningJobs({ restores: ["../x"], creates: [] })).toThrow();
    expect(() => parseRunningJobs({ restores: [7], creates: [] })).toThrow();
    expect(() => parseRunningJobs({ restores: [], creates: [], more: [] })).toThrow();
    expect(() => parseRunningJobs({ restores: [] })).toThrow();
    expect(() => parseRunningJobs({ restores: Array(RUNNING_JOBS_MAX + 1).fill(SERVER), creates: [] })).toThrow();
  });
});

describe("how far a job on a runner is, as it pushes it", () => {
  const STREAM = "abcdefghijklmnopqrstuv";

  it("is taken with the stream's other data", () => {
    const push = { items: [{ stream: STREAM, progress: [{ percent: 40, message: "Packing… (200 files)" }] }], alive: [STREAM] };
    expect(parseStreamPush(push)).toEqual(push);
  });

  it("has its message made printable", () => {
    const push = { items: [{ stream: STREAM, progress: [{ percent: 1, message: "a\nb\u0007" }] }], alive: [] };
    expect(parseStreamPush(push).items[0].progress).toEqual([{ percent: 1, message: "a b?" }]);
  });

  it.each([
    ["a percent above 100", { percent: 101, message: "x" }],
    ["a percent that is no number", { percent: Number.NaN, message: "x" }],
    ["a message of 201 characters", { percent: 1, message: "x".repeat(201) }],
    ["a field more", { percent: 1, message: "x", path: "/x" }],
  ])("is refused with %s", (_what, progress) => {
    expect(() => parseStreamPush({ items: [{ stream: STREAM, progress: [progress] }], alive: [] })).toThrow();
  });

  it("is refused with more than 64 lines in one item", () => {
    const many = Array.from({ length: 65 }, () => ({ percent: 1, message: "x" }));
    expect(() => parseStreamPush({ items: [{ stream: STREAM, progress: many }], alive: [] })).toThrow();
  });
});
