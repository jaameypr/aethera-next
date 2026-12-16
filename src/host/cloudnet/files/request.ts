import { TEXT_FILE_MAX_BYTES } from "../../limits";
import { fail, object, ProtocolError, whole } from "../../protocol/check";
import type { ShapeLimits } from "../../protocol/json-shape";
import {
  backupId,
  BACKUP_BYTES_MAX,
  BACKUP_ENTRIES_MAX,
  filePath,
  FOLDER_LIST_MAX,
  parseTemplateAt,
  seenVersion,
  serviceName,
  type TemplateAt,
} from "../../protocol/cloudnet-files";
import type { TarLimits } from "./tar";

/**
 * What the runner asks of the files helper: one request on a line, for one
 * service (or one template). The helper checks it all again: whoever reaches
 * its socket names a service and a path inside it, and nothing else of the
 * machine.
 *
 *   list, read, mkdir, rename, remove   on what a path names
 *   write     the body becomes the file, in one step; with `seen`, only if
 *             the file is still of that version
 *   measure   what the service's folder holds
 *   free      what its disk has free
 *   pack      the folder (or one in it) as a tar; for a backup, without what
 *             a start makes anew
 *   unpack    the body, a tar, next to the service's folder (a restore)
 *   working   how many processes still work in the service's folder
 *   swap      the unpacked folder takes the service's place
 *   swapBack  the folder from before takes it again
 *   settle    a restore's end: what it left next to the folder is set aside
 *   clear     what restores set aside is removed; names no service
 *   links     which links a template holds, at or below a path or on the way
 *             to it; names no service
 */
export type FilesRequest =
  | { op: "list"; service: string; path: string[] }
  | { op: "read"; service: string; path: string[]; text: boolean }
  | { op: "write"; service: string; path: string[]; seen?: string }
  | { op: "mkdir"; service: string; path: string[] }
  | { op: "rename"; service: string; path: string[]; to: string[] }
  | { op: "remove"; service: string; path: string[] }
  | { op: "measure"; service: string }
  | { op: "free"; service: string }
  | { op: "working"; service: string }
  | { op: "pack"; service: string; path: string[]; backup: boolean }
  | { op: "unpack"; service: string; backup: string; limits: TarLimits }
  | { op: "swap"; service: string; backup: string }
  | { op: "swapBack"; service: string; backup: string }
  | { op: "settle"; service: string; backup: string }
  | { op: "clear" }
  | ({ op: "links" } & TemplateAt);

export type FilesOp = FilesRequest["op"];

/** A request line: two paths of 4096 characters, each up to six bytes as JSON. */
export const FILES_LINE_MAX = 64 * 1024;
/** An answer line of any request but a list: a few numbers, or why it was refused. */
export const FILES_SAID_MAX = 64 * 1024;
/** The answer line of a list: a folder with names as long as they can be and all of them quotes. */
export const FILES_ANSWER_MAX = 3 * 1024 * 1024;
/**
 * What a list takes as JSON: the answer, its list, and five values for each
 * name. A plugin can take the helper over, and parsing 3 MiB of lists in
 * lists would cost the runner more memory than it has.
 */
export const FILES_ANSWER_SHAPE: ShapeLimits = { depth: 3, values: 5 * FOLDER_LIST_MAX + 16 };

/** What a text read takes; asked for as text, a larger file is refused before its bytes come. */
export const READ_TEXT_MAX = TEXT_FILE_MAX_BYTES;

export function filesRequestLine(r: FilesRequest): string {
  const joined: Record<string, unknown> = { ...r };
  if ("path" in r) joined.path = r.path.join("/");
  if ("to" in r) joined.to = r.to.join("/");
  return `${JSON.stringify(joined)}\n`;
}

export function parseFilesRequest(text: string): FilesRequest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail("The request is not JSON");
  }
  const op = (value as { op?: unknown } | null)?.op;
  const take = (...more: string[]) => object(value, ["op", "service", ...more]);
  switch (op) {
    case "list": {
      const o = take("path");
      return { op, service: serviceName(o.service), path: filePath(o.path, { folderItself: true }) };
    }
    case "pack": {
      const o = take("path", "backup");
      if (typeof o.backup !== "boolean") fail("Not whether it is for a backup");
      return { op, service: serviceName(o.service), path: filePath(o.path, { folderItself: true }), backup: o.backup };
    }
    case "read": {
      const o = take("path", "text");
      if (typeof o.text !== "boolean") fail("Not whether it is read as text");
      return { op, service: serviceName(o.service), path: filePath(o.path), text: o.text };
    }
    case "write": {
      const o = object(value, ["op", "service", "path"], ["seen"]);
      return {
        op,
        service: serviceName(o.service),
        path: filePath(o.path),
        ...(o.seen !== undefined ? { seen: seenVersion(o.seen) } : {}),
      };
    }
    case "mkdir":
    case "remove": {
      const o = take("path");
      return { op, service: serviceName(o.service), path: filePath(o.path) };
    }
    case "rename": {
      const o = take("path", "to");
      return { op, service: serviceName(o.service), path: filePath(o.path), to: filePath(o.to) };
    }
    case "clear":
      object(value, ["op"]);
      return { op };
    case "links": {
      const { prefix, name, path, below } = object(value, ["op", "prefix", "name", "path", "below"]);
      return { op, ...parseTemplateAt({ prefix, name, path, below }) };
    }
    case "measure":
    case "free":
    case "working":
      return { op, service: serviceName(take().service) };
    case "unpack": {
      const o = take("backup", "limits");
      const limits = object(o.limits, ["entries", "bytes"]);
      return {
        op,
        service: serviceName(o.service),
        backup: backupId(o.backup),
        limits: {
          entries: whole(limits.entries, 0, BACKUP_ENTRIES_MAX, "a count of files"),
          bytes: whole(limits.bytes, 0, BACKUP_BYTES_MAX, "a size"),
        },
      };
    }
    case "swap":
    case "swapBack":
    case "settle": {
      const o = take("backup");
      return { op, service: serviceName(o.service), backup: backupId(o.backup) };
    }
    default:
      throw new ProtocolError("Not a request the files helper takes");
  }
}
