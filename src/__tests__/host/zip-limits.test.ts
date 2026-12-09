import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import archiver from "archiver";
import {
  ZIP_MAX_ENTRIES,
  convertZipToTarGz,
  importStagedArchive,
} from "../../host/local/backup-archives";

let root: string;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-ziplimits-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.AETHERA_MAX_UPLOAD_BYTES;
});

async function writeZip(
  build: (archive: archiver.Archiver) => void,
  options: archiver.ArchiverOptions = {},
): Promise<string> {
  const file = path.join(root, `z${++counter}.zip`);
  const archive = archiver("zip", options);
  const done = pipeline(archive, createWriteStream(file));
  build(archive);
  await archive.finalize();
  await done;
  return file;
}

async function namesIn(file: string): Promise<string[]> {
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on("entry", (header, stream, next) => {
      names.push(header.name);
      stream.resume();
      stream.on("end", next);
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
    createReadStream(file).pipe(createGunzip()).pipe(extract);
  });
  return names;
}

const exists = (file: string) =>
  readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)));

describe("limits on converting a zip", () => {
  it("refuses more than ZIP_MAX_ENTRIES entries and leaves no output", async () => {
    const started = Date.now();
    const zip = await writeZip(
      (archive) => {
        for (let i = 0; i <= ZIP_MAX_ENTRIES; i++) archive.append("", { name: `e/${i}`, store: true });
      },
      { store: true },
    );
    console.log(`zip with ${ZIP_MAX_ENTRIES + 1} entries built in ${Date.now() - started} ms`);
    const out = path.join(root, "many.tar.gz");

    await expect(convertZipToTarGz(zip, out)).rejects.toThrow(
      "The zip holds more than 200000 entries",
    );
    expect(await exists(out)).toBe(false);
  }, 120_000);

  it("refuses an entry that would take the unpacked size over the upload limit", async () => {
    process.env.AETHERA_MAX_UPLOAD_BYTES = "1000";
    const zip = await writeZip((a) => {
      a.append("a".repeat(600), { name: "small" });
      a.append("b".repeat(1001), { name: "big" });
    });
    const out = path.join(root, "big.tar.gz");

    await expect(convertZipToTarGz(zip, out)).rejects.toThrow(/^The zip unpacks to more than 1000/);
    expect(await exists(out)).toBe(false);
  });

  it("leaves a link entry out", async () => {
    const zip = await writeZip((a) => {
      a.append("data", { name: "world/level.dat" });
      a.symlink("world/link", "/etc/passwd");
    });
    const out = path.join(root, "link.tar.gz");

    const paths = await convertZipToTarGz(zip, out);

    expect(paths).toEqual(["world/level.dat"]);
    expect(await namesIn(out)).toEqual(["world/level.dat"]);
  });

  it("renames entries, leaves out those renamed to null, and re-checks what it returns", async () => {
    const zip = await writeZip((a) => {
      a.append("1", { name: "pack/world/level.dat" });
      a.append("2", { name: "pack/readme.txt" });
      a.append("3", { name: "pack/evil" });
      a.append("4", { name: "pack/abs" });
    });
    const out = path.join(root, "rename.tar.gz");

    const paths = await convertZipToTarGz(zip, out, undefined, (name) => {
      if (name === "pack/readme.txt") return null;
      if (name === "pack/evil") return "../outside";
      if (name === "pack/abs") return "/etc/x";
      return name.replace(/^pack\//, "");
    });

    expect(paths).toEqual(["world/level.dat"]);
    expect(await namesIn(out)).toEqual(["world/level.dat"]);
  });

  it("makes the backup import fail with the reason and keep no partial file", async () => {
    process.env.AETHERA_MAX_UPLOAD_BYTES = "1000";
    const zip = await writeZip((a) => a.append("b".repeat(1001), { name: "world/big" }));
    const importDir = path.join(root, "imports");
    await mkdir(importDir, { recursive: true });

    await expect(importStagedArchive(importDir, zip, "x.zip")).rejects.toThrow(
      /^The uploaded file is not a backup archive that can be read \(The zip unpacks to more than 1000/,
    );
    expect(await readdir(importDir)).toEqual([]);
  });
});
