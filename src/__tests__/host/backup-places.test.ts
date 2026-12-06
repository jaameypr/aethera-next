import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { backupPlaces, placeLocation, readablePlace, recordPath } from "@/lib/hosts";
import { forgetAll, touch } from "@/lib/nodes/presence";

// Where a backup's archive is: its host and its place there, as its record
// keeps them. The record of a local backup keeps the full path on the panel's
// machine, as it always did; that of a node's backup, the archive's place in
// the node's backup folder. A record may name more places later (copies); a
// reader takes the first it can reach.

const root = path.join(os.tmpdir(), "aethera-backup-places-test");
const backupDir = path.join(root, "backup");
const NODE = "65f0000000000000000000aa";
const OTHER = "65f0000000000000000000bb";
const SERVER = "65f000000000000000000001";
let before: string | undefined;

beforeAll(() => {
  before = process.env.AETHERA_BACKUP_DIR;
  process.env.AETHERA_BACKUP_DIR = backupDir;
});

afterAll(() => {
  if (before === undefined) delete process.env.AETHERA_BACKUP_DIR;
  else process.env.AETHERA_BACKUP_DIR = before;
});

afterEach(() => forgetAll());

function codeOf(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "nothing thrown";
}

describe("the path a backup record keeps", () => {
  it("is the full path on the panel's machine for a local archive", () => {
    expect(recordPath(undefined, `${SERVER}/a.tar.gz`)).toBe(path.join(backupDir, SERVER, "a.tar.gz"));
    expect(placeLocation(undefined, path.join(backupDir, SERVER, "a.tar.gz"))).toBe(`${SERVER}/a.tar.gz`);
  });

  it("is the archive's place in the node's backup folder for a node's archive", () => {
    expect(recordPath(NODE, `${SERVER}/a.tar.gz`)).toBe(`${SERVER}/a.tar.gz`);
    expect(placeLocation(NODE, `${SERVER}/a.tar.gz`)).toBe(`${SERVER}/a.tar.gz`);
    expect(recordPath(NODE, `${SERVER}/backup-2026 u0.tar.gz`)).toBe(`${SERVER}/backup-2026 u0.tar.gz`);
  });

  it.each([
    "../a.tar.gz",
    "/etc/passwd",
    `${SERVER}/../a.tar.gz`,
    `${SERVER}/.hidden.tar.gz`,
    `${SERVER}/a/b.tar.gz`,
    "imports/a.tar.gz",
    "restores/0f8fad5b-d9cb-469f-a165-70867728950e.tar.gz",
    `C:\\backups\\${SERVER}\\a.tar.gz`,
    `${SERVER}/a\u0000.tar.gz`,
    "",
  ])("is refused for a node's archive when it is %j", (where) => {
    expect(codeOf(() => recordPath(NODE, where))).toBe("OUTSIDE_SERVER_DIR");
    expect(codeOf(() => placeLocation(NODE, where))).toBe("OUTSIDE_SERVER_DIR");
  });
});

describe("the places of a backup", () => {
  it("are its own place first, then its copies", () => {
    const backup = {
      host: NODE,
      path: `${SERVER}/a.tar.gz`,
      copies: [{ path: path.join(backupDir, SERVER, "a.tar.gz") }, { host: OTHER, path: `${SERVER}/a.tar.gz` }],
    };
    expect(backupPlaces(backup)).toEqual([
      { host: NODE, location: `${SERVER}/a.tar.gz` },
      { location: `${SERVER}/a.tar.gz` },
      { host: OTHER, location: `${SERVER}/a.tar.gz` },
    ]);
  });

  it("leave out a place whose path is not one", () => {
    expect(backupPlaces({ host: NODE, path: "../x", copies: [{ path: "/elsewhere/x" }] })).toEqual([]);
  });

  it("are read where the backup's host can be reached", () => {
    expect(readablePlace({ path: path.join(backupDir, SERVER, "a.tar.gz") })).toEqual({ location: `${SERVER}/a.tar.gz` });
    touch(NODE);
    expect(readablePlace({ host: NODE, path: `${SERVER}/a.tar.gz` })).toEqual({ host: NODE, location: `${SERVER}/a.tar.gz` });
  });

  it("are read from a copy when the backup's own node is away", () => {
    const backup = { host: NODE, path: `${SERVER}/a.tar.gz`, copies: [{ path: path.join(backupDir, SERVER, "a.tar.gz") }] };
    expect(readablePlace(backup)).toEqual({ location: `${SERVER}/a.tar.gz` });
  });

  it("cannot be read while every node they are on is away", () => {
    expect(codeOf(() => readablePlace({ host: NODE, path: `${SERVER}/a.tar.gz` }))).toBe("HOST_UNREACHABLE");
    expect(() => readablePlace({ host: NODE, path: `${SERVER}/a.tar.gz` })).toThrow(
      "The node this backup is on cannot be reached right now",
    );
  });

  it("cannot be read when no path of the record is one", () => {
    expect(codeOf(() => readablePlace({ path: "/elsewhere/a.tar.gz" }))).toBe("OUTSIDE_SERVER_DIR");
  });
});

describe("the record of a backup", () => {
  it("has no field for copies unless it has one, and keeps a copy's host and path", async () => {
    const { BackupModel } = await import("@/lib/db/models/backup");
    const fields = {
      serverId: SERVER,
      name: "a",
      filename: "a.tar.gz",
      path: `${SERVER}/a.tar.gz`,
      host: NODE,
      createdBy: SERVER,
    };
    expect(new BackupModel(fields).toObject()).not.toHaveProperty("copies");
    const copied = new BackupModel({ ...fields, copies: [{ path: path.join(backupDir, SERVER, "a.tar.gz"), size: 3 }] });
    expect(copied.validateSync()).toBeUndefined();
    expect(backupPlaces(copied.toObject())).toEqual([
      { host: NODE, location: `${SERVER}/a.tar.gz` },
      { location: `${SERVER}/a.tar.gz` },
    ]);
  });
});
