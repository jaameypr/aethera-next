import { TEXT_FILE_MAX_BYTES } from "../limits";
import { amount, bool, fail, list, object, text, whole } from "./check";
import { isTemplatePart, templateFileProblem } from "./cloudnet";

/**
 * The files and the backups of static services (#60, #61), as the panel and
 * a CloudNet runner say them: `cloudnet.files.*` and `cloudnet.backups.*`.
 *
 * A static service keeps its folder between its runs, at
 * <CloudNet's folder>/local/services/<its name>. An order names the service
 * and a path inside that folder, never a path of the node. What is in the
 * folder is written by plugins, so no path is trusted on the node either: it
 * is walked there without following a link (cloudnet/files/place.ts).
 *
 *   cloudnet.files.list      { service, path } → FolderList
 *   cloudnet.files.read      { service, path } → TextRead
 *   cloudnet.files.write     { service, path, content, seen? } → { version }
 *   cloudnet.files.mkdir     { service, path } → nothing
 *   cloudnet.files.rename    { service, from, to } → nothing
 *   cloudnet.files.remove    { service, path } → nothing
 *   cloudnet.files.upload    { service, path, transfer, size? } → nothing
 *   cloudnet.files.download  { service, path, transfer } → nothing: a file as
 *                            it is, a folder ("" is the whole) as .tar.gz
 *   cloudnet.files.links     { prefix, name, path, below } → LinksFound: of a
 *                            template, not a service. It changes nothing; a
 *                            runner from before it answers UNKNOWN_ORDER
 *
 *   cloudnet.backups.create    { service, backup } → BackupMade
 *   cloudnet.backups.list      {} → BackupList
 *   cloudnet.backups.restore   { service, backup } → BackupRestored
 *   cloudnet.backups.remove    { backup } → nothing
 *   cloudnet.backups.download  { backup, transfer } → nothing
 *
 * A text is read with its version, the SHA-256 of its bytes. A write that
 * names the version it was read with (`seen`) is refused when the file is
 * another one by now, so two who edit one file do not undo each other.
 *
 * A backup is named by the id its record has in the panel, so the panel can
 * match the two again after either was away.
 *
 * Pure: it is bundled into the panel and into the CloudNet runner.
 */

export const CLOUDNET_FILES_ORDERS = [
  "cloudnet.files.list",
  "cloudnet.files.read",
  "cloudnet.files.write",
  "cloudnet.files.mkdir",
  "cloudnet.files.rename",
  "cloudnet.files.remove",
  "cloudnet.files.upload",
  "cloudnet.files.download",
  "cloudnet.files.links",
  "cloudnet.backups.create",
  "cloudnet.backups.list",
  "cloudnet.backups.restore",
  "cloudnet.backups.remove",
  "cloudnet.backups.download",
] as const;
export type CloudnetFilesOrderType = (typeof CLOUDNET_FILES_ORDERS)[number];

// ---------------------------------------------------------------------------
// Names and paths
// ---------------------------------------------------------------------------

/**
 * A service's name, which is its folder's: its task, a splitter and a
 * number, in the letters CloudNet takes, and never a dot in front. The node
 * keeps folders of its own next to the services' (a restore under way), and
 * they all start with a dot.
 */
const SERVICE_NAME = /^[A-Za-z0-9_*#~+=@-][A-Za-z0-9._*#~+=@-]{0,118}[0-9]$/;

export function isServiceName(value: unknown): value is string {
  return typeof value === "string" && SERVICE_NAME.test(value);
}

export function serviceName(value: unknown): string {
  if (!isServiceName(value)) fail("Not a service's name");
  return value;
}

/** The whole path inside a service's folder, in characters. */
export const FILE_PATH_MAX = 4096;
/** Folders below each other in a path. The walk holds one open per level, and gives up at 100. */
export const FILE_DEPTH_MAX = 64;
/** One name, in bytes: what Linux takes. */
const NAME_MAX_BYTES = 255;

/**
 * CloudNet's own folder in a service's: its wrapper.json holds the key the
 * service speaks to the node with. It is no file of the server's: not shown,
 * not read, not written, not in a backup. CloudNet writes it at each start.
 */
export const WRAPPER_FOLDER = ".wrapper";
/** Folders at the top of a service's that CloudNet makes anew at a start: not in a backup. */
const MADE_AT_START = new Set([WRAPPER_FOLDER, ".inject", "temp"]);
/** Those a server may fetch anew itself: which one does is server-kind.ts's to say, and only then is a backup without them. */
const FETCHED_AT_START = new Set(["libraries", "versions", "cache"]);
/** Those a restore takes over from the folder before where the backup has none. */
export const KEPT_AT_RESTORE: readonly string[] = [WRAPPER_FOLDER, ".inject", ...FETCHED_AT_START];
/** Files the node writes itself on the way to a write that is whole or not at all: left out everywhere. */
const OWN_TEMP = /^\.aethera-[0-9a-f]{12}\.tmp$/;

const encoder = new TextEncoder();

/**
 * Whether a name can be said in an order at all: no control character, and
 * none that stands for bytes that were no text (a name on Linux is bytes).
 */
export function isFileName(name: string): boolean {
  return (
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    !/[/\u0000-\u001f\u007f�]/.test(name) &&
    encoder.encode(name).byteLength <= NAME_MAX_BYTES
  );
}

/** Whether what stands at the top of a service's folder is CloudNet's or the node's own, not the server's. */
export function isOwnName(name: string, depth: number): boolean {
  return (depth === 0 && name === WRAPPER_FOLDER) || OWN_TEMP.test(name);
}

/** Whether what stands there is left out of a backup. `anew`: of a server that fetches its libraries at a start. */
export function isLeftOutOfBackup(name: string, depth: number, anew: boolean): boolean {
  return (depth === 0 && (MADE_AT_START.has(name) || (anew && FETCHED_AT_START.has(name)))) || isOwnName(name, depth);
}

/**
 * The parts of a path inside a service's folder: names with "/" between
 * them. Refused: an absolute path, "." and "..", an empty part, and a path
 * into CloudNet's own folder. "" is the folder itself, where it is allowed.
 */
export function filePath(value: unknown, o: { folderItself?: boolean } = {}): string[] {
  if (typeof value !== "string" || value.length > FILE_PATH_MAX) fail("Not a path");
  if (value === "") {
    if (!o.folderItself) fail("The path names no file");
    return [];
  }
  const parts = value.split("/");
  if (parts.length > FILE_DEPTH_MAX) fail("The path is nested too deeply");
  if (!parts.every(isFileName)) fail("The path does not stay inside the service's folder");
  if (parts.some((name, depth) => isOwnName(name, depth))) fail("This folder is CloudNet's own");
  return parts;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Names of one folder in an answer; the rest of a larger folder is not read. */
export const FOLDER_LIST_MAX = 5000;

export type FileEntryKind = "file" | "folder" | "link" | "other";

export interface FolderEntry {
  name: string;
  /** A link is listed as one: never followed, only removed or renamed. "other": a pipe, a device. */
  kind: FileEntryKind;
  size: number;
  /** Milliseconds since 1970. */
  modifiedAt: number;
}

export interface FolderList {
  entries: FolderEntry[];
  /** There is more in the folder than is listed. */
  truncated: boolean;
}

const KINDS: readonly string[] = ["file", "folder", "link", "other"];

export function parseFolderList(value: unknown): FolderList {
  const o = object(value, ["entries", "truncated"]);
  const entries = list(o.entries, FOLDER_LIST_MAX, "names").map((one): FolderEntry => {
    const e = object(one, ["name", "kind", "size", "modifiedAt"]);
    if (typeof e.name !== "string" || !isFileName(e.name)) fail("Not a file's name");
    if (typeof e.kind !== "string" || !KINDS.includes(e.kind)) fail("Not a kind of file");
    return {
      name: e.name,
      kind: e.kind as FileEntryKind,
      size: amount(e.size, "a size"),
      modifiedAt: amount(e.modifiedAt, "a time"),
    };
  });
  return { entries, truncated: bool(o.truncated, "whether there is more") };
}

export interface FileAt {
  service: string;
  path: string[];
}

/** The arguments of list and download: a service and a path, "" for its whole folder. */
export function parseFolderAt(value: unknown): FileAt {
  const o = object(value, ["service", "path"]);
  return { service: serviceName(o.service), path: filePath(o.path, { folderItself: true }) };
}

/** The arguments of read, mkdir and remove: a service and what is named in it, never the folder itself. */
export function parseFileAt(value: unknown): FileAt {
  const o = object(value, ["service", "path"]);
  return { service: serviceName(o.service), path: filePath(o.path) };
}

const SHA256 = /^[0-9a-f]{64}$/;
/** The version of a file that is not there: a write that has seen it makes a new file, and changes none. */
export const NO_FILE_VERSION = "none";

export function seenVersion(value: unknown): string {
  if (value !== NO_FILE_VERSION && (typeof value !== "string" || !SHA256.test(value))) fail("Not a file's version");
  return value as string;
}

export interface TextRead {
  content: string;
  version: string;
}

export function parseTextRead(value: unknown): TextRead {
  const o = object(value, ["content", "version"]);
  return { content: text(o.content, TEXT_FILE_MAX_BYTES, "a text file"), version: seenVersion(o.version) };
}

export function parseTextWritten(value: unknown): { version: string } {
  return { version: seenVersion(object(value, ["version"]).version) };
}

export function parseFileWrite(value: unknown): FileAt & { content: string; seen?: string } {
  const o = object(value, ["service", "path", "content"], ["seen"]);
  const at = parseFileAt({ service: o.service, path: o.path });
  const content = text(o.content, TEXT_FILE_MAX_BYTES, "a text file");
  if (encoder.encode(content).byteLength > TEXT_FILE_MAX_BYTES) fail("The text is larger than a text file may be");
  return { ...at, content, ...(o.seen !== undefined ? { seen: seenVersion(o.seen) } : {}) };
}

export function parseFileRename(value: unknown): { service: string; from: string[]; to: string[] } {
  const o = object(value, ["service", "from", "to"]);
  const from = filePath(o.from);
  const to = filePath(o.to);
  if (from.every((name, i) => to[i] === name)) fail("A folder cannot be moved into itself");
  return { service: serviceName(o.service), from, to };
}

const TRANSFER_ID = /^[A-Za-z0-9_-]{22}$/;

function transferId(value: unknown): string {
  if (typeof value !== "string" || !TRANSFER_ID.test(value)) fail("Not a transfer");
  return value;
}

export function parseFileUpload(value: unknown): FileAt & { transfer: string; size?: number } {
  const o = object(value, ["service", "path", "transfer"], ["size"]);
  return {
    ...parseFileAt({ service: o.service, path: o.path }),
    transfer: transferId(o.transfer),
    ...(o.size !== undefined ? { size: whole(o.size, 0, Number.MAX_SAFE_INTEGER, "a size") } : {}),
  };
}

export function parseFileDownload(value: unknown): FileAt & { transfer: string } {
  const o = object(value, ["service", "path", "transfer"]);
  return { ...parseFolderAt({ service: o.service, path: o.path }), transfer: transferId(o.transfer) };
}

// ---------------------------------------------------------------------------
// The links of a template
// ---------------------------------------------------------------------------

/** A path in a template of the storage `local`, <CloudNet's folder>/local/templates/<prefix>/<name>. */
export interface TemplateAt {
  prefix: string;
  name: string;
  path: string[];
  /** True: the folder the path names ([] for the whole template) with all below it, and the way there. False: only the way to what it names. */
  below: boolean;
}

export function parseTemplateAt(value: unknown): TemplateAt {
  const o = object(value, ["prefix", "name", "path", "below"]);
  if (!isTemplatePart(o.prefix) || !isTemplatePart(o.name)) fail("Not a template");
  const below = bool(o.below, "whether what is below it counts");
  if (o.path === "" && below) return { prefix: o.prefix, name: o.name, path: [], below };
  const problem = templateFileProblem(o.path);
  if (problem) fail(problem);
  return { prefix: o.prefix, name: o.name, path: (o.path as string).split("/"), below };
}

/** Links an answer names, at most, and the characters of one of them. */
export const LINKS_NAMED_MAX = 10;
export const LINK_PATH_MAX = 512;

export interface LinksFound {
  /** Their paths from CloudNet's folder on, to be shown: what is no visible character is a "?", and a long one is cut. */
  links: string[];
  /** False: there may be more. It named as many as it may, or could not look into every folder. */
  whole: boolean;
}

export function parseLinksFound(value: unknown): LinksFound {
  const o = object(value, ["links", "whole"]);
  const links = list(o.links, LINKS_NAMED_MAX, "links").map((one) => text(one, LINK_PATH_MAX, "a link's path"));
  if (links.includes("")) fail("A link has a path");
  return { links, whole: bool(o.whole, "whether these are all") };
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

const BACKUP_ID = /^[0-9a-f]{24}$/;

export function isBackupId(value: unknown): value is string {
  return typeof value === "string" && BACKUP_ID.test(value);
}

export function backupId(value: unknown): string {
  if (!isBackupId(value)) fail("Not a backup's id");
  return value;
}

export function parseBackupOf(value: unknown): { service: string; backup: string } {
  const o = object(value, ["service", "backup"]);
  return { service: serviceName(o.service), backup: backupId(o.backup) };
}

export function parseBackupOnly(value: unknown): { backup: string } {
  return { backup: backupId(object(value, ["backup"]).backup) };
}

export function parseBackupDownload(value: unknown): { backup: string; transfer: string } {
  const o = object(value, ["backup", "transfer"]);
  return { backup: backupId(o.backup), transfer: transferId(o.transfer) };
}

/**
 * What was done about the world before its files were read:
 *   saved        the server wrote everything and said so, and wrote nothing more until the archive was made
 *   unconfirmed  it was told to, and did not say within its time that it had
 *   stopped      nothing ran, so nothing was written
 *   none         it runs, and is no Minecraft server with save commands (a proxy)
 */
export const SAVE_STATES = ["saved", "unconfirmed", "stopped", "none"] as const;
export type SaveState = (typeof SAVE_STATES)[number];

/** Files and folders of one backup. */
export const BACKUP_ENTRIES_MAX = 1_000_000;
/** What one backup unpacks to: 500 GiB. */
export const BACKUP_BYTES_MAX = 500 * 1024 ** 3;
/** Backups a node keeps; one more is refused. */
export const BACKUPS_PER_NODE_MAX = 1000;

export interface BackupMade {
  /** Of the archive (.tar.gz) on the node. */
  size: number;
  sha256: string;
  /** Files and folders in it, and what they hold unpacked. */
  entries: number;
  bytes: number;
  /** Links, pipes and what vanished while it was read: not in the archive. */
  skipped: number;
  /** Files that got shorter while they were read: in the archive, with zeros at their end. */
  cut: number;
  saved: SaveState;
}

const MADE = ["size", "sha256", "entries", "bytes", "skipped", "cut", "saved"];

function made(o: Record<string, unknown>): BackupMade {
  if (typeof o.sha256 !== "string" || !SHA256.test(o.sha256)) fail("Not a checksum");
  if (!(SAVE_STATES as readonly unknown[]).includes(o.saved)) fail("Not how the world was saved");
  return {
    size: amount(o.size, "a size"),
    sha256: o.sha256,
    entries: whole(o.entries, 0, BACKUP_ENTRIES_MAX, "a count of files"),
    bytes: amount(o.bytes, "a size"),
    skipped: amount(o.skipped, "a count of files"),
    cut: amount(o.cut, "a count of files"),
    saved: o.saved as SaveState,
  };
}

export function parseBackupMade(value: unknown): BackupMade {
  return made(object(value, MADE));
}

/** A backup as the node keeps it: what it was made as, of which service, and when. */
export interface BackupKept extends BackupMade {
  backup: string;
  service: string;
  createdAt: number;
}

export function parseBackupKept(value: unknown): BackupKept {
  const o = object(value, ["backup", "service", "createdAt", ...MADE]);
  return {
    ...made(o),
    backup: backupId(o.backup),
    service: serviceName(o.service),
    createdAt: amount(o.createdAt, "a time"),
  };
}

/** A backup being made or restored now. */
export interface BackupRunning {
  backup: string;
  service: string;
  work: "create" | "restore";
}

/**
 * What the node gave up on after the restore of `backup`, after hours of
 * trying: the service's files are whole and in place, the rest is for a
 * person to do. Said until the service's next restore.
 */
export interface RestoreLeft {
  backup: string;
  service: string;
  /** The service ran before the restore and could not be started again. */
  start: boolean;
  /** The game mode that is still in the maintenance the node switched on; null: none is. */
  maintenance: string | null;
}

export interface BackupList {
  backups: BackupKept[];
  running: BackupRunning[];
  left: RestoreLeft[];
}

/** Backups a node makes or restores at once: each reads and writes the disk the servers play on. */
export const BACKUP_JOBS_MAX = 2;
/** More than that may be listed: restores that are brought to their end after a stop. */
const RUNNING_MAX = 16;
export const RESTORES_LEFT_MAX = 64;
export const TASK_NAME_MAX = 120;

export function parseBackupList(value: unknown): BackupList {
  const o = object(value, ["backups", "running", "left"]);
  return {
    backups: list(o.backups, BACKUPS_PER_NODE_MAX, "backups").map(parseBackupKept),
    running: list(o.running, RUNNING_MAX, "backups").map((one): BackupRunning => {
      const r = object(one, ["backup", "service", "work"]);
      if (r.work !== "create" && r.work !== "restore") fail("Not what is done with a backup");
      return { backup: backupId(r.backup), service: serviceName(r.service), work: r.work };
    }),
    left: list(o.left, RESTORES_LEFT_MAX, "restores").map((one): RestoreLeft => {
      const l = object(one, ["backup", "service", "start", "maintenance"]);
      return {
        backup: backupId(l.backup),
        service: serviceName(l.service),
        start: bool(l.start, "whether the service is to be started"),
        maintenance: l.maintenance === null ? null : text(l.maintenance, TASK_NAME_MAX, "a game mode's name"),
      };
    }),
  };
}

/** Whether the service runs again after its restore: not when it did not run before. */
export interface BackupRestored {
  started: boolean;
}

export function parseBackupRestored(value: unknown): BackupRestored {
  return { started: bool(object(value, ["started"]).started, "whether the service was started") };
}

export function noArguments(value: unknown): void {
  object(value, []);
}
