import {
  amount,
  bool,
  containerId,
  fail,
  finite,
  list,
  object,
  optionalText,
  stringRecord,
  text,
  whole,
} from "./check";
import {
  ADDONS_LIST_MAX,
  ANALYSE_MAX_NAMES,
  FILE_TREE_MAX_ENTRIES,
  LOG_LINE_MAX_CHARS,
  LOG_TAIL_MAX_LINES,
  TEXT_FILE_MAX_BYTES,
} from "../limits";
import { checkFirewallState } from "../firewall/status";
import { LISTING_PARTS_MAX } from "../paths";
import { ROUTE_NAME, ROUTES_MAX } from "../rules/routing";
import type {
  AddonFile,
  BackupArchive,
  BackupComponent,
  BackupContents,
  BackupJobResult,
  BackupProgress,
  ContainerInspection,
  ContainerMetrics,
  ContainerSummary,
  DeployedContainer,
  FileNode,
  FirewallState,
  FolderListing,
  FoundTextFile,
  LogEntry,
  LogLine,
  PortCheck,
  RouteReason,
  RoutingState,
  RunningServerContainer,
  TextFileRead,
  TextFileWrite,
} from "../types";

/**
 * What a runner answers to the orders that act on its host, checked by the
 * panel before it uses any of it: the shape of each result, every length and
 * count, and nothing more than the panel reads. A result that does not fit
 * fails its order.
 */

/** Labels a server's container carries that reach the panel: the Aethera ones. */
export const AETHERA_LABEL = /^aethera\.[a-z0-9][a-z0-9._-]{0,119}$/;
export const LABELS_MAX = 64;
const LABEL_VALUE_MAX = 1024;

/** The most containers a list from a node holds. */
export const CONTAINERS_MAX = 2000;

export function labels(value: unknown): Record<string, string> {
  return stringRecord(value, { max: LABELS_MAX, name: AETHERA_LABEL, valueMax: LABEL_VALUE_MAX, what: "labels" });
}

/** An order that answers nothing: no result at all. */
export function nothing(value: unknown): undefined {
  if (value !== undefined && value !== null) fail("This order answers nothing");
  return undefined;
}

export function parseDeployed(value: unknown): DeployedContainer {
  const o = object(value, ["containerId", "status"]);
  return { containerId: containerId(o.containerId), status: text(o.status, 64, "a container state") };
}

export function parseInspection(value: unknown): ContainerInspection | null {
  if (value === null) return null;
  const o = object(value, ["state", "labels"]);
  let state: ContainerInspection["state"] = null;
  if (o.state !== null) {
    const s = object(o.state, ["running", "exitCode", "oomKilled", "status"], ["startedAt"]);
    const startedAt = optionalText(s.startedAt, 64, "a time");
    state = {
      running: bool(s.running, "running"),
      exitCode: whole(s.exitCode, -1, 1_000_000, "an exit code"),
      oomKilled: bool(s.oomKilled, "out of memory"),
      status: text(s.status, 32, "a container state"),
      ...(startedAt !== undefined ? { startedAt } : {}),
    };
  }
  return { state, labels: labels(o.labels) };
}

/** The most variables, and the longest one, in what `containers.givenEnv` answers: what a spec may carry, and the image's own. */
export const GIVEN_ENV_MAX = 1024;
const GIVEN_ENV_ENTRY_MAX = 33 * 1024;

/** A container's env beyond its image's own ("NAME=value" each), or null for a container that is not there. */
export function parseGivenEnv(value: unknown): string[] | null {
  if (value === null) return null;
  return list(value, GIVEN_ENV_MAX, "variables").map((entry) => text(entry, GIVEN_ENV_ENTRY_MAX, "a variable"));
}

function summary(value: unknown): ContainerSummary {
  const o = object(value, ["id", "name", "image", "state", "status", "ports", "created"]);
  return {
    id: containerId(o.id),
    name: text(o.name, 256, "a container name"),
    image: text(o.image, 512, "an image name"),
    state: text(o.state, 32, "a container state"),
    status: text(o.status, 128, "a container status"),
    ports: list(o.ports, 64, "ports").map((port) => {
      const p = object(port, ["privatePort", "type"], ["publicPort"]);
      const type = text(p.type, 8, "a protocol");
      if (type !== "tcp" && type !== "udp" && type !== "sctp") fail("Not a protocol");
      return {
        privatePort: whole(p.privatePort, 0, 65535, "a port"),
        ...(p.publicPort !== undefined ? { publicPort: whole(p.publicPort, 0, 65535, "a port") } : {}),
        type,
      };
    }),
    created: whole(o.created, 0, Number.MAX_SAFE_INTEGER, "a time"),
  };
}

export function parseSummaries(value: unknown): ContainerSummary[] {
  return list(value, CONTAINERS_MAX, "containers").map(summary);
}

export function parseRunningServers(value: unknown): RunningServerContainer[] {
  return list(value, CONTAINERS_MAX, "containers").map((one) => {
    const o = object(one, ["id", "state", "labels"]);
    return { id: containerId(o.id), state: text(o.state, 32, "a container state"), labels: labels(o.labels) };
  });
}

function stream(value: unknown): "stdout" | "stderr" {
  if (value !== "stdout" && value !== "stderr") fail("Not an output stream");
  return value;
}

export function parseLogEntries(value: unknown): LogEntry[] {
  return list(value, LOG_TAIL_MAX_LINES, "log lines").map((one) => {
    const o = object(one, ["stream", "timestamp", "message"]);
    return {
      stream: stream(o.stream),
      timestamp: o.timestamp === null ? null : text(o.timestamp, 64, "a time"),
      message: text(o.message, LOG_LINE_MAX_CHARS + 16, "a log line"),
    };
  });
}

export function parseLogLine(value: unknown): LogLine {
  const o = object(value, ["stream", "message", "timestamp"]);
  return {
    stream: stream(o.stream),
    message: text(o.message, LOG_LINE_MAX_CHARS + 16, "a log line"),
    timestamp: text(o.timestamp, 64, "a time"),
  };
}

export function parseMetrics(value: unknown): ContainerMetrics {
  const o = object(value, ["time", "cpu", "memory"]);
  const cpu = object(o.cpu, ["percent", "cores"]);
  const memory = object(o.memory, ["usedBytes", "limitBytes", "percent"]);
  return {
    time: whole(o.time, 0, Number.MAX_SAFE_INTEGER, "a time"),
    cpu: { percent: finite(cpu.percent, 0, 409_600, "a CPU use"), cores: whole(cpu.cores, 0, 4096, "a number of cores") },
    memory: {
      usedBytes: amount(memory.usedBytes, "a memory size"),
      limitBytes: amount(memory.limitBytes, "a memory size"),
      percent: finite(memory.percent, 0, 100_000, "a memory use"),
    },
  };
}

export function parsePortCheck(value: unknown): PortCheck {
  const o = value as { status?: unknown } | null;
  switch (o?.status) {
    case "free":
      object(value, ["status"]);
      return { status: "free" };
    case "taken": {
      const t = object(value, ["status", "by"], ["container"]);
      if (t.by !== "container" && t.by !== "listener") fail("Not who holds a port");
      const container = optionalText(t.container, 256, "a container name");
      return { status: "taken", by: t.by, ...(container !== undefined ? { container } : {}) };
    }
    case "unknown": {
      const u = object(value, ["status", "reason"]);
      return { status: "unknown", reason: text(u.reason, 500, "a reason") };
    }
    default:
      fail("Not a port check");
  }
}

export function parseSize(value: unknown): number {
  return amount(value, "a size");
}

/** JSON-encoded text is at most this much longer than the file it came from. */
const TEXT_MAX_CHARS = TEXT_FILE_MAX_BYTES;

export function parseTextFileRead(value: unknown): TextFileRead {
  const status = (value as { status?: unknown } | null)?.status;
  if (status === "ok") {
    const o = object(value, ["status", "content"]);
    return { status: "ok", content: text(o.content, TEXT_MAX_CHARS, "a text file") };
  }
  if (status === "missing" || status === "not-plain" || status === "too-large") {
    object(value, ["status"]);
    return { status };
  }
  fail("Not a text file read");
}

export function parseTextFileWrite(value: unknown): TextFileWrite {
  const status = (value as { status?: unknown } | null)?.status;
  if (status === "ok" || status === "missing" || status === "not-plain" || status === "too-large") {
    object(value, ["status"]);
    return { status };
  }
  fail("Not a text file write");
}

export function parseFoundTextFiles(value: unknown): { files: FoundTextFile[]; counted: number } {
  const o = object(value, ["files", "counted"]);
  return {
    files: list(o.files, 1000, "files").map((one) => {
      const f = object(one, ["path", "size"]);
      return { path: text(f.path, 4096, "a path"), size: amount(f.size, "a size") };
    }),
    counted: whole(o.counted, 0, Number.MAX_SAFE_INTEGER, "a count"),
  };
}

export function parseUptime(value: unknown): { uptimeSeconds: number } {
  const o = object(value, ["uptimeSeconds"]);
  return { uptimeSeconds: amount(o.uptimeSeconds, "an uptime") };
}

/** Whether the runner makes its servers' containers hardened (AETHERA_SERVER_HARDENING). */
export function parseHardening(value: unknown): { on: boolean } {
  const o = object(value, ["on"]);
  return { on: bool(o.on, "whether it hardens") };
}

// ---------------------------------------------------------------------------
// Files and add-ons of a server on a node
// ---------------------------------------------------------------------------

/** Entries of a file tree a runner sends at most: the host reads no more (limits.ts). */
export const FILE_TREE_MAX_NODES = FILE_TREE_MAX_ENTRIES;
/** Levels of a file tree: the host lists five below the folder's own. */
const FILE_TREE_MAX_DEPTH = 7;
/** Add-ons of one kind a runner lists at most: the host reads no more (limits.ts). */
export const ADDONS_MAX = ADDONS_LIST_MAX;
const NAME_MAX = 255;

/** One name of a folder's entry: not empty, not "." or "..", no slash, no NUL. */
function entryName(value: unknown): string {
  const name = text(value, NAME_MAX, "a file name");
  if (!name || name === "." || name === ".." || /[/\u0000]/.test(name)) fail("Not a file name");
  return name;
}

/**
 * A server's file tree. Each path is its folder's path, a slash and its
 * name: what the panel shows is what it names when it asks again, and the
 * runner works out where that is itself.
 */
export function parseFileTree(value: unknown): FileNode[] {
  let count = 0;
  const level = (v: unknown, parent: string, depth: number): FileNode[] => {
    if (depth > FILE_TREE_MAX_DEPTH) fail("A file tree too deep");
    return list(v, FILE_TREE_MAX_NODES, "files").map((one) => {
      if (++count > FILE_TREE_MAX_NODES) fail("A file tree too large");
      const o = object(one, ["name", "path", "isDirectory", "size", "modifiedAt"], ["children", "truncated"]);
      const name = entryName(o.name);
      const path = text(o.path, 4096, "a path");
      if (path !== (parent ? `${parent}/${name}` : name)) fail("A path that is not its folder's and its name");
      const node: FileNode = {
        name,
        path,
        isDirectory: bool(o.isDirectory, "a folder mark"),
        size: amount(o.size, "a size"),
        modifiedAt: amount(o.modifiedAt, "a time"),
      };
      if (o.children !== undefined) {
        if (!node.isDirectory) fail("A file with entries");
        node.children = level(o.children, path, depth + 1);
      }
      if (o.truncated !== undefined) {
        const cut = bool(o.truncated, "a cut mark");
        if (!node.isDirectory) fail("A file marked as listed in part");
        if (cut) node.truncated = true;
      }
      return node;
    });
  };
  return level(value, "", 0);
}

export function parseFileRead(value: unknown): { content: string; size: number } {
  const o = object(value, ["content", "size"]);
  return {
    content: text(o.content, TEXT_FILE_MAX_BYTES, "a text file"),
    size: whole(o.size, 0, TEXT_FILE_MAX_BYTES, "a size"),
  };
}

export function parseAddonFile(value: unknown): AddonFile {
  const o = object(value, ["name", "filename", "size", "modifiedAt", "enabled"]);
  return {
    name: text(o.name, NAME_MAX, "an add-on's name"),
    filename: entryName(o.filename),
    size: amount(o.size, "a size"),
    modifiedAt: amount(o.modifiedAt, "a time"),
    enabled: bool(o.enabled, "an add-on's state"),
  };
}

export function parseAddonList(value: unknown): AddonFile[] {
  return list(value, ADDONS_MAX, "add-ons").map(parseAddonFile);
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

/** Where an archive is named: "<server id>/<file>" and the like, never more than this. */
const LOCATION_MAX = 512;
/** A file name inside an archive, as an analysis lists it. */
const ARCHIVE_ENTRY_MAX = 4096;
const BACKUP_COMPONENTS: readonly BackupComponent[] = ["world", "config", "mods", "plugins", "datapacks"];

function location(value: unknown): string {
  const where = text(value, LOCATION_MAX, "the location of an archive");
  if (!where || where.includes("\0")) fail("Not the location of an archive");
  return where;
}

/** An archive a runner made or received: where it is in its backup folder, and its size. */
export function parseBackupArchive(value: unknown): BackupArchive {
  const o = object(value, ["location", "size"]);
  return { location: location(o.location), size: whole(o.size, 0, Number.MAX_SAFE_INTEGER, "a size") };
}

/** The size of an archive, or null when there is none. */
export function parseArchiveSize(value: unknown): number | null {
  return value === null ? null : whole(value, 0, Number.MAX_SAFE_INTEGER, "a size");
}

/** The most servers a runner names as having a backup job under way, per kind. */
export const RUNNING_JOBS_MAX = 1000;
const SERVER_ID = /^[0-9a-f]{24}$/;

/** The servers a runner has a backup job under way for: their ids, per kind. */
export function parseRunningJobs(value: unknown): { restores: string[]; creates: string[] } {
  const o = object(value, ["restores", "creates"]);
  const ids = (v: unknown) =>
    list(v, RUNNING_JOBS_MAX, "server ids").map((id) => {
      if (typeof id !== "string" || !SERVER_ID.test(id)) fail("Not a server id");
      return id;
    });
  return { restores: ids(o.restores), creates: ids(o.creates) };
}

/** What a runner found in an archive: at most ANALYSE_MAX_NAMES names in all. */
export function parseBackupContents(value: unknown): BackupContents {
  const o = object(value, ["components", "truncated", "totalFiles", "totalSize"]);
  const c = object(o.components, [...BACKUP_COMPONENTS]);
  let names = 0;
  const components = {} as Record<BackupComponent, string[]>;
  for (const component of BACKUP_COMPONENTS) {
    components[component] = list(c[component], ANALYSE_MAX_NAMES, "names").map((name) => {
      if (++names > ANALYSE_MAX_NAMES) fail("Too many names in an analysis");
      const entry = text(name, ARCHIVE_ENTRY_MAX, "a name in an archive");
      if (!entry || entry.includes("\0")) fail("Not a name in an archive");
      return entry;
    });
  }
  return {
    components,
    truncated: bool(o.truncated, "a cut mark"),
    totalFiles: whole(o.totalFiles, 0, Number.MAX_SAFE_INTEGER, "a number of files"),
    totalSize: whole(o.totalSize, 0, Number.MAX_SAFE_INTEGER, "a size"),
  };
}

/**
 * What came of a backup job on a runner: the archive a create made (with
 * its SHA-256, which a runner of before does not say), nothing for a
 * restore. An import never runs on a node (imported archives are kept on the
 * panel's machine).
 */
export function parseBackupJobResult(value: unknown): BackupJobResult {
  const type = (value as { type?: unknown } | null)?.type;
  if (type === "backup:create") {
    const o = object(value, ["type", "location", "size"], ["sha256"]);
    return {
      type,
      ...parseBackupArchive({ location: o.location, size: o.size }),
      ...(o.sha256 !== undefined ? { sha256: sha256Hex(o.sha256, "a SHA-256") } : {}),
    };
  }
  if (type === "backup:restore") {
    object(value, ["type"]);
    return { type };
  }
  fail("Not the result of a backup job a node runs");
}

/** How far a job is, as a runner says it: a percent and a short, printable text. */
export function parseBackupProgress(value: unknown, printable: (text: string) => string): BackupProgress {
  const o = object(value, ["percent", "message"]);
  return {
    percent: finite(o.percent, 0, 100, "a percent"),
    message: printable(text(o.message, BACKUP_PROGRESS_MESSAGE_MAX, "a message")),
  };
}

/** The text of one progress line from a runner, at most. */
export const BACKUP_PROGRESS_MESSAGE_MAX = 200;

/** A job's progress as a runner sends it: what parseBackupProgress takes, whatever the job said. */
export function sentProgress(p: BackupProgress): BackupProgress {
  const percent = Number.isFinite(p.percent) ? Math.min(Math.max(p.percent, 0), 100) : 0;
  return { percent, message: String(p.message).slice(0, BACKUP_PROGRESS_MESSAGE_MAX) };
}

/** How far a restore is that a runner still runs (null: it said nothing yet); null when none runs into the server. */
export function parseRestoreProgress(
  value: unknown,
  printable: (text: string) => string,
): { progress: BackupProgress | null } | null {
  if (value === null) return null;
  const o = object(value, ["progress"]);
  return { progress: o.progress === null ? null : parseBackupProgress(o.progress, printable) };
}

// ---------------------------------------------------------------------------
// A server's folder on its way between hosts
// ---------------------------------------------------------------------------

const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256Hex(value: unknown, what: string): string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) fail(`Not ${what}`);
  return value;
}

function count(value: unknown, what: string): number {
  return whole(value, 0, Number.MAX_SAFE_INTEGER, what);
}

/**
 * What a server's folder holds, as a runner lists it (types.ts,
 * FolderListing): the counts, the digest, a part for each entry at the top
 * of the folder (at most LISTING_PARTS_MAX, each named once), and how many
 * entries belong to another user, which cannot be more than there are.
 */
export function parseFolderListing(value: unknown): FolderListing {
  const o = object(value, ["files", "folders", "links", "others", "bytes", "digest", "parts", "foreign"]);
  const files = count(o.files, "a number of files");
  const folders = count(o.folders, "a number of folders");
  const links = count(o.links, "a number of links");
  const others = count(o.others, "a number of other entries");
  const names = new Set<string>();
  const parts = list(o.parts, LISTING_PARTS_MAX, "parts").map((value) => {
    const part = object(value, ["name", "digest"]);
    const name = entryName(part.name);
    if (names.has(name)) fail("A part named twice");
    names.add(name);
    return { name, digest: sha256Hex(part.digest, "the digest of a part") };
  });
  const entries = files + folders + links + others;
  return {
    files,
    folders,
    links,
    others,
    bytes: count(o.bytes, "a number of bytes"),
    digest: sha256Hex(o.digest, "the digest of a folder"),
    parts,
    foreign: o.foreign === null ? null : whole(o.foreign, 0, Math.min(entries, Number.MAX_SAFE_INTEGER), "a number of entries"),
  };
}

/** How many entries and bytes of a server's folder arrived on a runner. */
export function parseReceivedFolder(value: unknown): { entries: number; bytes: number } {
  const o = object(value, ["entries", "bytes"]);
  return { entries: count(o.entries, "a number of entries"), bytes: count(o.bytes, "a number of bytes") };
}

/** A folder a runner moved out of the way of a server's folder: hidden, one name, kept as it was. */
const MOVED_ASIDE = /^\.orphaned-[^/\\\u0000]+$/;

/** Where the folder that was in the way of a placed server's folder went, if one was. */
export function parsePlacedFolder(value: unknown): { movedAside: string | null } {
  const o = object(value, ["movedAside"]);
  if (o.movedAside === null) return { movedAside: null };
  const name = entryName(o.movedAside);
  if (!MOVED_ASIDE.test(name)) fail("Not a folder moved aside");
  return { movedAside: name };
}

/** The size and SHA-256 (hex) of a backup archive on a runner. */
export function parseChecksum(value: unknown): { size: number; sha256: string } {
  const o = object(value, ["size", "sha256"]);
  return { size: count(o.size, "a size"), sha256: sha256Hex(o.sha256, "a SHA-256") };
}

const ROUTER_WORDS: readonly RoutingState["router"][] = [
  "off",
  "running",
  "restarting",
  "stopped",
  "missing",
  "waiting-port",
  "name-taken",
];
const ROUTE_REASONS: readonly RouteReason[] = [
  "no-container",
  "not-a-server",
  "other-server",
  "not-on-network",
  "no-port",
  "name-twice",
];
const ROUTING_DETAIL_MAX = 4096;

/** What a runner answers to the routing orders: the state of its host's router and routes. */
export function parseRoutingState(value: unknown): RoutingState {
  const o = object(value, ["router", "current", "startedAt", "detail", "routes", "networks"]);
  if (typeof o.router !== "string" || !(ROUTER_WORDS as readonly string[]).includes(o.router)) fail("Not a router state");
  const detail =
    o.detail === null
      ? null
      : // Docker's words or the router's log lines: line breaks become spaces, other control characters a "?".
        text(o.detail, ROUTING_DETAIL_MAX, "a detail")
          .replace(/[\t\n\r\v\f\u2028\u2029]/g, " ")
          .replace(/[\p{C}]/gu, "?");
  const routes = list(o.routes, ROUTES_MAX, "routes").map((one) => {
    const r = object(one, ["name", "live"], ["reason"]);
    if (typeof r.name !== "string" || !ROUTE_NAME.test(r.name)) fail("Not a route name");
    const live = bool(r.live, "a route flag");
    if (r.reason === undefined) return { name: r.name, live };
    if (typeof r.reason !== "string" || !(ROUTE_REASONS as readonly string[]).includes(r.reason)) fail("Not a route reason");
    return { name: r.name, live, reason: r.reason as RouteReason };
  });
  return {
    router: o.router as RoutingState["router"],
    current: bool(o.current, "a flag"),
    startedAt: o.startedAt === null ? null : whole(o.startedAt, 0, 2 ** 53, "a time"),
    detail,
    routes,
    networks: whole(o.networks, 0, 1_000_000, "a count"),
  };
}

/** What a runner answers to firewall.status: what its node's firewall sync applied last. */
export function parseFirewallState(value: unknown): FirewallState {
  return checkFirewallState(value) ?? fail("Not a firewall state");
}
