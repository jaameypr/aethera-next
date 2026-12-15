import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { JobInputError } from "@/host/errors";
import { openTemplateZip, TEMPLATE_ZIP_MAX_BYTES, TEMPLATE_ZIP_MAX_ENTRIES } from "@/host/local/template-zip";
import { TEMPLATE_UPLOAD_MAX_BYTES } from "@/host/protocol/cloudnet";
import { madeZip, type MadeEntry } from "./made-zip";
import { overlappingZip } from "./overlap-zip";

// A zip for a template is checked whole before a file of it goes to
// CloudNet, which would not refuse a bomb and stops at a bad name only once
// it has written the files before it.

let root: string;
let made = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-template-zip-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

async function file(bytes: Buffer): Promise<string> {
  const name = path.join(root, `z${++made}.zip`);
  await writeFile(name, bytes);
  return name;
}

async function code(bytes: Buffer): Promise<string | undefined> {
  try {
    (await openTemplateZip(await file(bytes))).close();
  } catch (err) {
    expect(err).toBeInstanceOf(JobInputError);
    return (err as JobInputError).code;
  }
  return undefined;
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream as never).text();
}

const good: MadeEntry = { name: "server.properties", data: "motd=hi" };

describe("a zip for a template", () => {
  it("gives its files with their sizes, and the folders that hold nothing", async () => {
    const zip = await openTemplateZip(
      await file(
        madeZip([
          { name: "plugins/", mode: 0o040755 },
          { name: "plugins/Über/config.yml", data: "a: 1", mode: 0o100644 },
          { name: "logs/" },
          { name: "empty", method: 0 },
          good,
        ]),
      ),
    );
    expect(zip.files).toEqual([
      { path: "plugins/Über/config.yml", size: 4 },
      { path: "empty", size: 0 },
      { path: "server.properties", size: 7 },
    ]);
    expect(zip.folders).toEqual(["logs"]);
    expect(zip.bytes).toBe(11);
    // In any order, and again.
    expect(await text(await zip.open(2))).toBe("motd=hi");
    expect(await text(await zip.open(0))).toBe("a: 1");
    expect(await text(await zip.open(1))).toBe("");
    await expect(zip.open(3)).rejects.toThrow();
    zip.close();
  });

  it("may hold nothing at all", async () => {
    const zip = await openTemplateZip(await file(madeZip([])));
    expect([zip.files, zip.folders, zip.bytes]).toEqual([[], [], 0]);
    zip.close();
  });

  it.each([
    "../evil.jar", "a/../../evil.jar", "a/..", "/etc/cron.d/x", "\\evil", "a\\..\\b", "C:\\x", "C:/../x", "./x", "a/./b", "a//b", "//x",
    "a\u0000b", "a\nb", "a\u202eb", "..", "../", "/", "x".repeat(300),
  ])("is refused as a whole for the name %j", async (name) => {
    expect(await code(madeZip([good, { name, data: "x" }, { name: "after", data: "x" }]))).toBe("ZIP_NAME");
  });

  it.each([
    ["a link", 0o120777],
    ["a device", 0o020666],
    ["a pipe", 0o010666],
    ["a socket", 0o140666],
    ["a folder with a file's name", 0o040755],
  ])("is refused for %s", async (_what, mode) => {
    expect(await code(madeZip([good, { name: "x", data: "/etc/passwd", mode }]))).toBe("ZIP_LINK");
  });

  it("is refused when it is encrypted or packed another way", async () => {
    expect(await code(madeZip([{ ...good, flags: 1 }]))).toBe("ZIP_ENCRYPTED");
    expect(await code(madeZip([{ ...good, method: 12 }]))).toBe("ZIP_METHOD");
  });

  it("is refused for a name that is there twice, also as a file and a folder", async () => {
    expect(await code(madeZip([good, good]))).toBe("ZIP_TWICE");
    expect(await code(madeZip([{ name: "a", data: "x" }, { name: "a/b", data: "x" }]))).toBe("ZIP_TWICE");
    expect(await code(madeZip([{ name: "a", data: "x" }, { name: "a/" }]))).toBe("ZIP_TWICE");
    expect(await code(madeZip([{ name: "a/b/", mode: 0o040755 }, { name: "a/b/c", data: "x" }, { name: "a/b/d", data: "x" }]))).toBeUndefined();
  });

  it("is refused as a bomb: too many entries, too much, far more than its size, or bytes used twice", async () => {
    const empty = Array.from({ length: TEMPLATE_ZIP_MAX_ENTRIES + 1 }, (_, i) => ({ name: `f/${i}`, method: 0 }));
    expect(await code(madeZip(empty))).toBe("ZIP_ENTRIES");
    expect(await code(madeZip([{ name: "big", data: "x", size: TEMPLATE_UPLOAD_MAX_BYTES + 1 }]))).toBe("ZIP_FILE_TOO_LARGE");
    const most = Array.from({ length: 3 }, (_, i) => ({ name: `f${i}`, data: "x", size: TEMPLATE_UPLOAD_MAX_BYTES }));
    expect(3 * TEMPLATE_UPLOAD_MAX_BYTES).toBeGreaterThan(TEMPLATE_ZIP_MAX_BYTES);
    expect(await code(madeZip(most))).toBe("ZIP_TOO_LARGE");
    expect(await code(madeZip([{ name: "zeros", data: Buffer.alloc(101 * 1024 * 1024) }]))).toBe("ZIP_RATIO");
    expect(await code(overlappingZip({ blob: Buffer.alloc(1024), copies: 3, name: (i) => `f${i}` }))).toBe("ZIP_OVERLAP");
  });

  it("fails while it is read when a file holds more than it says", async () => {
    const zip = await openTemplateZip(await file(madeZip([{ name: "lie", data: Buffer.alloc(64 * 1024), size: 10 }])));
    await expect(text(await zip.open(0))).rejects.toThrow();
    zip.close();
  });

  it("is refused when it is no zip", async () => {
    expect(await code(Buffer.from("not a zip"))).toBe("ZIP_UNREADABLE");
    expect(await code(Buffer.alloc(0))).toBe("ZIP_UNREADABLE");
    const cut = madeZip([good, { name: "b", data: "x".repeat(100) }]);
    expect(await code(cut.subarray(0, cut.length - 30))).toBe("ZIP_UNREADABLE");
  });
});
