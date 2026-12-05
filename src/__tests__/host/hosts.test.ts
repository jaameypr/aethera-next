import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import {
  backupLocation,
  getLocalHost,
  hostFor,
  localBackupPath,
  localUploadPath,
  serverRef,
  uploadName,
} from "@/lib/hosts";

// Where the panel gets its hosts from, and how what its records keep (full
// paths on the panel's machine) becomes what a host is told (names inside its
// directories).

const root = path.join(os.tmpdir(), "aethera-hosts-test");
const backupDir = path.join(root, "backup");
const uploadDir = path.join(root, "world_upload");
const before: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of ["AETHERA_BACKUP_DIR", "AETHERA_WORLD_UPLOAD_DIR"]) before[key] = process.env[key];
  process.env.AETHERA_BACKUP_DIR = backupDir;
  process.env.AETHERA_WORLD_UPLOAD_DIR = uploadDir;
});

afterAll(() => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function codeOf(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "nothing thrown";
}

describe("the host of a server or a backup", () => {
  it.each([[undefined], [null], [{}], [{ host: undefined }], [{ host: null }], [{ host: "" }], [{ host: "local" }]])(
    "is the local host for %j: no value means the machine the panel runs on",
    (record) => {
      const host = hostFor(record);

      expect(host.id).toBe("local");
      expect(host).toBe(getLocalHost());
    },
  );

  it("cannot be reached when the panel does not know it", () => {
    expect(codeOf(() => hostFor({ host: "node-7" }))).toBe("HOST_UNREACHABLE");
    expect(() => hostFor({ host: "node-7" })).toThrow('Host "node-7" is not known to this panel');
  });

  it("is told which server a call is about with plain data", () => {
    const id = { toString: () => "65f000000000000000000001" };

    expect(
      serverRef({ _id: id, projectKey: "proj", identifier: "mc", name: "ignored" } as never),
    ).toEqual({ id: "65f000000000000000000001", projectKey: "proj", identifier: "mc" });
  });
});

describe("the archive of a backup on the local host", () => {
  it("is kept in the record as its full path, and named to the host by where it is", () => {
    const stored = localBackupPath("65f000000000000000000001/one.tar.gz");

    expect(stored).toBe(path.join(backupDir, "65f000000000000000000001", "one.tar.gz"));
    expect(backupLocation({ path: stored })).toBe("65f000000000000000000001/one.tar.gz");
    expect(backupLocation({ path: path.join(backupDir, "imports", "1-x.tar.gz") })).toBe(
      "imports/1-x.tar.gz",
    );
  });

  it.each(["../outside.tar.gz", "a/../../outside.tar.gz", "", ".", path.join(root, "outside.tar.gz")])(
    "is not the location %j, which is not a file inside the backup directory",
    (location) => {
      expect(codeOf(() => localBackupPath(location))).toBe("OUTSIDE_SERVER_DIR");
    },
  );

  it.each([
    path.join(root, "outside.tar.gz"),
    path.join(root, "backup-old", "x.tar.gz"),
    path.join(backupDir, "..", "outside.tar.gz"),
    backupDir,
    "relative/x.tar.gz",
    "",
  ])("is not read from a record whose path is %j", (stored) => {
    expect(codeOf(() => backupLocation({ path: stored }))).toBe("OUTSIDE_SERVER_DIR");
  });
});

describe("the file of a user's upload", () => {
  it("is kept in the record as its full path, and named to the store by its name", () => {
    const stored = localUploadPath("my-world-world.zip");

    expect(stored).toBe(path.join(uploadDir, "my-world-world.zip"));
    expect(uploadName({ storagePath: stored })).toBe("my-world-world.zip");
  });

  it.each(["../x.zip", "a/x.zip", "..", "", path.join(root, "x.zip")])(
    "cannot have the name %j",
    (name) => {
      expect(codeOf(() => localUploadPath(name))).toBe("INVALID_NAME");
    },
  );

  it.each([
    path.join(root, "outside.zip"),
    path.join(uploadDir, "sub", "x.zip"),
    path.join(uploadDir, "..", "outside.zip"),
    path.join(root, "world_upload-old", "x.zip"),
    uploadDir,
    "relative.zip",
    "",
  ])("is not read from a record whose path is %j", (stored) => {
    expect(codeOf(() => uploadName({ storagePath: stored }))).toBe("OUTSIDE_SERVER_DIR");
  });
});
