import { createHash, type Hash } from "node:crypto";
import { LISTING_PARTS_MAX } from "../paths";

/**
 * The rule a server's folder is listed by (types.ts, FolderListing), the
 * same wherever the entries are read: on a host from the folder itself
 * (local/folder-transfer.ts), and on the panel from the tar that passes
 * through it on its way from the source to the target of a move. Each entry
 * is one JSON line, in the order they come (names sorted in each folder, a
 * folder before what is in it); the digest is the SHA-256 of all lines, and
 * each entry at the top of the folder has a digest of its own with what is
 * below it, so a difference can be named.
 */

/** What a listing says, but for what only a host can tell (entries of other kinds, their owners). */
export interface FolderDigest {
  files: number;
  folders: number;
  links: number;
  bytes: number;
  digest: string;
  parts: { name: string; digest: string }[];
}

export interface FolderDigester {
  /** A folder, before what is in it. */
  folder(segments: readonly string[]): void;
  /** A plain file: its size and the SHA-256 (hex) of its content. */
  file(segments: readonly string[], size: number, sha256: string): void;
  /** A link, as the link it is: what it points to. */
  link(segments: readonly string[], target: string): void;
  /** What was added, once all of it was. */
  end(): FolderDigest;
}

/** One entry's line: `JSON.stringify([path, ...fields])` and "\n", the path relative, with "/". */
export function listingLine(segments: readonly string[], fields: readonly unknown[]): string {
  return `${JSON.stringify([segments.join("/"), ...fields])}\n`;
}

/** Adds entries in the order of the listing, and says what they come to. */
export function folderDigester(): FolderDigester {
  const counts = { files: 0, folders: 0, links: 0, bytes: 0 };
  const whole = createHash("sha256");
  const parts: { name: string; digest: string }[] = [];
  let tops = 0;
  let part: { name: string; hash: Hash } | null = null;

  const endPart = () => {
    if (part) parts.push({ name: part.name, digest: part.hash.digest("hex") });
    part = null;
  };
  const line = (segments: readonly string[], fields: readonly unknown[]) => {
    const text = listingLine(segments, fields);
    whole.update(text);
    if (segments.length === 1) {
      endPart();
      // No more parts than a listing names: a folder with more at its top has none.
      if (++tops <= LISTING_PARTS_MAX) part = { name: segments[0], hash: createHash("sha256") };
    }
    part?.hash.update(text);
  };

  return {
    folder(segments) {
      counts.folders++;
      line(segments, ["d"]);
    },
    file(segments, size, sha256) {
      counts.files++;
      counts.bytes += size;
      line(segments, ["f", size, sha256]);
    },
    link(segments, target) {
      counts.links++;
      line(segments, ["l", target]);
    },
    end() {
      endPart();
      return { ...counts, digest: whole.digest("hex"), parts: tops <= LISTING_PARTS_MAX ? parts : [] };
    },
  };
}
