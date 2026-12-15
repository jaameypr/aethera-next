import type { Readable } from "node:stream";
import yauzl from "yauzl";
import { JobInputError } from "../errors";
import { TEMPLATE_UPLOAD_MAX_BYTES, templateFileProblem } from "../protocol/cloudnet";
import { sizeText } from "../rules/sizes";
import type { TemplateZip } from "../types";
import { nodeStreamToWeb } from "./files";

/**
 * A zip a user uploaded for a template of a CloudNet network (#60): checked
 * whole before a byte of it goes anywhere, then read file by file.
 *
 * It is not given to CloudNet to unpack: CloudNet takes 5 MiB at most, stops
 * at a name with `..` only once it has written the files before it, has no
 * guard against a bomb, and answers as if all went well when the zip cannot
 * be read. So the panel refuses the zip as a whole for one entry it does not
 * take: a name that is no path inside a template, a link or another special
 * file, an encrypted or an unknown kind of entry, the same name twice, or
 * entries that share their bytes.
 *
 * The sizes in the zip's directory are what the limits count; the reader
 * fails an entry that holds more or less than its size says.
 */

/** Files and folders in one zip, at most: each file is a call to CloudNet. */
export const TEMPLATE_ZIP_MAX_ENTRIES = 10_000;
/** What all files of one zip unpack to, at most; the zip itself is no larger either. */
export const TEMPLATE_ZIP_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** A zip that unpacks to more than this, and to more than RATIO_MAX times its size, is a bomb. */
const RATIO_FROM_BYTES = 100 * 1024 * 1024;
const RATIO_MAX = 200;

/** The bytes of an entry's own header in the zip, before its name. */
const LOCAL_HEADER_BYTES = 30;

const refuse = (message: string, code: string, limit?: number) => new JobInputError(message, code, limit);
const unreadable = () => refuse("The file could not be read as a zip", "ZIP_UNREADABLE");
const badName = () => refuse("The zip holds a name that is no path inside a template; it is refused", "ZIP_NAME");
const tooMany = () => refuse(`The zip holds more than ${TEMPLATE_ZIP_MAX_ENTRIES} files and folders`, "ZIP_ENTRIES");

/** What the mode of an entry says it is: 0 where the zip gives none. */
const kindOf = (entry: yauzl.Entry) => (entry.externalFileAttributes >>> 16) & 0o170000;
const FOLDER = 0o040000;
const FILE = 0o100000;

/** What the reader says of a name that is absolute, has a `..` or a backslash. */
const NAME_TEXT = /file\s?name|relative path|absolute path/i;

function check(zip: yauzl.ZipFile): Promise<{ files: yauzl.Entry[]; folders: string[]; bytes: number }> {
  return new Promise((resolve, reject) => {
    const cursor = (zip as unknown as { readEntryCursor?: unknown }).readEntryCursor;
    const directoryAt = typeof cursor === "number" ? cursor : zip.fileSize;
    const files = new Map<string, yauzl.Entry>();
    const folders = new Set<string>();
    const spans: { from: number; to: number }[] = [];
    let bytes = 0;
    let ended = false;
    const end = (err: Error | null) => {
      if (ended) return;
      ended = true;
      zip.removeAllListeners("entry");
      if (err) return reject(err);
      try {
        resolve(whole());
      } catch (caught) {
        reject(caught);
      }
    };

    const take = (entry: yauzl.Entry) => {
      if (spans.length >= TEMPLATE_ZIP_MAX_ENTRIES) throw tooMany();
      const from = entry.relativeOffsetOfLocalHeader;
      spans.push({ from, to: from + LOCAL_HEADER_BYTES + entry.fileNameLength + entry.compressedSize });
      const isFolder = entry.fileName.endsWith("/");
      const name = isFolder ? entry.fileName.slice(0, -1) : entry.fileName;
      if (templateFileProblem(name)) throw badName();
      const kind = kindOf(entry);
      if (kind !== 0 && kind !== (isFolder ? FOLDER : FILE)) {
        throw refuse("The zip holds a link or another special file; it is refused", "ZIP_LINK");
      }
      if (entry.isEncrypted()) throw refuse("The zip is encrypted", "ZIP_ENCRYPTED");
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw refuse("The zip is packed in a way the panel does not read", "ZIP_METHOD");
      }
      if (isFolder) {
        folders.add(name);
        return;
      }
      if (files.has(name)) throw twice();
      files.set(name, entry);
      if (entry.uncompressedSize > TEMPLATE_UPLOAD_MAX_BYTES) {
        throw refuse(`A file in the zip is larger than ${sizeText(TEMPLATE_UPLOAD_MAX_BYTES)}`, "ZIP_FILE_TOO_LARGE", TEMPLATE_UPLOAD_MAX_BYTES);
      }
      bytes += entry.uncompressedSize;
      if (bytes > TEMPLATE_ZIP_MAX_BYTES) {
        throw refuse(`The zip unpacks to more than ${sizeText(TEMPLATE_ZIP_MAX_BYTES)}`, "ZIP_TOO_LARGE", TEMPLATE_ZIP_MAX_BYTES);
      }
    };

    /** What only the whole directory shows. */
    const whole = () => {
      if (bytes > RATIO_FROM_BYTES && bytes > zip.fileSize * RATIO_MAX) {
        throw refuse("The zip unpacks to far more than its own size; it is refused", "ZIP_RATIO");
      }
      spans.sort((a, b) => a.from - b.from);
      for (let i = 0; i < spans.length; i++) {
        if (spans[i].to > (spans[i + 1]?.from ?? directoryAt)) throw refuse("The zip's entries overlap; it is refused", "ZIP_OVERLAP");
      }
      // A name that is a file and a folder at once; what holds something needs no call of its own.
      const holding = new Set<string>();
      for (const name of [...files.keys(), ...folders]) {
        for (let at = name.lastIndexOf("/"); at > 0; at = name.lastIndexOf("/", at - 1)) holding.add(name.slice(0, at));
      }
      for (const name of files.keys()) if (holding.has(name) || folders.has(name)) throw twice();
      return { files: [...files.values()], folders: [...folders].filter((name) => !holding.has(name)), bytes };
    };

    zip.on("entry", (entry: yauzl.Entry) => {
      // Nothing thrown here may escape into the reader's callback.
      try {
        take(entry);
      } catch (err) {
        return end(err as Error);
      }
      zip.readEntry();
    });
    zip.once("end", () => end(null));
    zip.once("error", (err: Error) => end(NAME_TEXT.test(err.message) ? badName() : unreadable()));
    zip.readEntry();
  });
}

const twice = () => refuse("The zip holds the same name twice; it is refused", "ZIP_TWICE");

/** Opens and checks the zip at `file`. Fails with a JobInputError for one that is refused; the caller closes it. */
export async function openTemplateZip(file: string): Promise<TemplateZip> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    // Strict: a backslash in a name is refused instead of being made a slash.
    yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true }, (err, opened) => {
      if (opened) resolve(opened);
      else reject((err as NodeJS.ErrnoException | null)?.code === "ENOENT" ? err! : unreadable());
    });
  });
  try {
    if (zip.fileSize > TEMPLATE_ZIP_MAX_BYTES) {
      throw refuse(`The zip is larger than ${sizeText(TEMPLATE_ZIP_MAX_BYTES)}`, "ZIP_TOO_LARGE", TEMPLATE_ZIP_MAX_BYTES);
    }
    // Refused before the directory is read.
    if (zip.entryCount > TEMPLATE_ZIP_MAX_ENTRIES) throw tooMany();
    const { files, folders, bytes } = await check(zip);
    // An error of the reader now is the one of the entry that is read.
    zip.on("error", () => {});
    return {
      files: files.map((entry) => ({ path: entry.fileName, size: entry.uncompressedSize })),
      folders,
      bytes,
      open: (index) =>
        new Promise<ReadableStream<Uint8Array>>((resolve, reject) => {
          const entry = files[index];
          if (!entry) return reject(new Error("No such file in the zip"));
          zip.openReadStream(entry, (err, stream) => {
            if (err || !stream) return reject(unreadable());
            resolve(nodeStreamToWeb(stream as Readable));
          });
        }),
      close: () => zip.close(),
    };
  } catch (err) {
    zip.close();
    throw err;
  }
}
