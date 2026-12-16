/**
 * The host interface: everything the panel asks of a machine that runs
 * server containers.
 *
 * There is one implementation today, the local host (the machine the panel
 * runs on). A node will be a second one: the same calls, carried to a runner.
 * That is what shapes this file:
 *
 *   - Arguments and results are plain data that survives JSON: no Mongoose
 *     documents, no `Date`, no functions. Times are milliseconds since the
 *     epoch.
 *   - A call names a server and a path relative to its folder, never an
 *     absolute path. The implementation works out the folder and refuses
 *     anything outside the data and backup directory.
 *   - What flows (a followed log, events, metrics, a download) is an explicit
 *     stream: either a sink the call feeds until it is stopped, or a web
 *     `ReadableStream` of bytes.
 *   - Every call can fail because the host cannot be reached (`HostError`
 *     with code HOST_UNREACHABLE on a host behind a connection; Docker's own
 *     error on the local host).
 */

// ---------------------------------------------------------------------------
// Naming things
// ---------------------------------------------------------------------------

/** The server a call is about. The host derives folder and container name from it. */
export interface ServerRef {
  /** The server's id in the panel. Names its backup folder. */
  id: string;
  projectKey: string;
  identifier: string;
}

// ---------------------------------------------------------------------------
// Hostname routing
// ---------------------------------------------------------------------------

export type ProxyKind = "paper" | "fabric" | "neoforge";

/**
 * Why a route is left out of the routes file. name-twice: the wish names it
 * for two servers, so neither has it. no-bridge: CloudNet's route, on a
 * machine whose Docker has no bridge network to reach it by.
 */
export type RouteReason =
  | "no-container"
  | "not-a-server"
  | "other-server"
  | "not-on-network"
  | "no-port"
  | "name-twice"
  | "no-bridge";

/** A hostname for the proxy of the CloudNet node on this machine (#64): its port, at the bridge's own address. */
export interface CloudnetRoute {
  name: string;
  port: number;
  proxyProtocol: boolean;
}

export interface RoutingWish {
  /** The host's players' domain; null: routing off here (then `routes` is empty). */
  domain: string | null;
  /** Never a hostname or a backend: the host makes both. */
  routes: { name: string; server: ServerRef }[];
  /** On the panel's own machine only: no node takes a wish with it. */
  cloudnet?: CloudnetRoute;
}

export interface RoutingState {
  router: "off" | "running" | "restarting" | "stopped" | "missing" | "waiting-port" | "name-taken";
  /** It runs the image and settings this host code pins; false: an update is ready. */
  current: boolean;
  startedAt: number | null;
  /** Docker's words or the router's last log lines (20 lines, 200 characters each) when it does not run. */
  detail: string | null;
  routes: { name: string; live: boolean; reason?: RouteReason }[];
  networks: number;
}

export interface HostRouting {
  /** Router on or off, these routes; answers the state after the file was written. */
  apply(wish: RoutingWish): Promise<RoutingState>;
  status(): Promise<RoutingState>;
  /** Recreates the router from the pinned image and settings: every player on the host is disconnected for a moment. */
  restartRouter(): Promise<RoutingState>;
}

// ---------------------------------------------------------------------------
// The node's firewall
// ---------------------------------------------------------------------------

/**
 * What the node's firewall sync applied last (its status.json): whether
 * Aethera's block is in force, the ports it lets in, the SSH ports the
 * firewall keeps open, when it applied the list (UTC) and why it last refused
 * or failed.
 */
export interface FirewallState {
  on: boolean;
  ports: { port: number; proto: "tcp" | "udp" }[];
  sshPorts: number[];
  appliedAt: string | null;
  error: string | null;
}

export interface HostFirewall {
  /** What the sync applied last; off where it never ran. It changes nothing. */
  status(): Promise<FirewallState>;
}

/** Something that keeps delivering until it is stopped. */
export interface StreamHandle {
  stop(): void;
}

// ---------------------------------------------------------------------------
// Containers
// ---------------------------------------------------------------------------

/**
 * What a server's container is created from. The panel decides it; the host
 * adds what only the host knows or must guarantee: the container's name, the
 * one mount (the server's own folder at /data) and the labels that say whose
 * container it is.
 */
export interface ContainerSpec {
  preset?: string;
  image?: string;
  tag?: string;
  env?: Record<string, string>;
  ports?: { container: number; host?: number; protocol?: "tcp" | "udp" }[];
  labels?: Record<string, string>;
  restartPolicy?: string;
  resources?: Record<string, unknown>;
  stopTimeout?: number;
  interactive?: boolean;
  /** Routed by hostname: the container joins its project's network only and publishes no game port. `proxy` is the kind of PROXY file written for it. */
  routing?: { proxy: ProxyKind | "none" };
  /** The kind whose PROXY switch is turned off in the server's folder before the container is made (a server that is no longer routed). */
  proxyOff?: ProxyKind;
}

export interface DeployedContainer {
  containerId: string;
  /** Docker's word for it right after the start: "running" or "healthy". */
  status: string;
}

export interface ContainerState {
  running: boolean;
  exitCode: number;
  oomKilled: boolean;
  /** Docker's own state word: running, exited, restarting, … */
  status: string;
  startedAt?: string;
}

export interface ContainerInspection {
  /** null if Docker reported no state for it. */
  state: ContainerState | null;
  /** The labels the container was created with. */
  labels: Record<string, string>;
}

/** How a container is removed. Each is what one part of the panel does today. */
export type ContainerRemoval =
  /** Let the server save, wait up to `stopTimeoutSeconds`, then remove. */
  | { mode: "graceful"; stopTimeoutSeconds: number }
  /** Remove at once, running or not. Named volumes are kept. */
  | { mode: "force" }
  /**
   * For a container that is being replaced: ask it to stop (it normally has
   * already; a failure to stop is ignored), then remove it at once.
   */
  | { mode: "replace"; stopTimeoutSeconds: number }
  /**
   * Remove it only if it is not running (Docker's own refusal, so no window
   * between a look and the removal): a running or restarting one is refused
   * (REFUSED, CONTAINER_RUNNING_TEXT) and left as it is. A runner of before
   * this mode refuses it as a way it does not know.
   */
  | { mode: "stopped" };

export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: { privatePort: number; publicPort?: number; type: string }[];
  created: number;
}

export interface RunningServerContainer {
  id: string;
  state: string;
  labels: Record<string, string>;
}

export interface LogEntry {
  stream: "stdout" | "stderr";
  /** ISO time, or null if Docker recorded none. */
  timestamp: string | null;
  message: string;
}

export interface LogLine {
  stream: "stdout" | "stderr";
  message: string;
  /** ISO time Docker recorded for the line */
  timestamp: string;
}

export interface ContainerMetrics {
  /** When the sample was taken, milliseconds since the epoch. */
  time: number;
  cpu: { percent: number; cores: number };
  memory: { usedBytes: number; limitBytes: number; percent: number };
}

export interface HostContainerEvent {
  action: string;
  containerId: string;
  /** The container's labels and Docker's own attributes (exitCode, …). */
  attributes: Record<string, string>;
  /** Milliseconds since the epoch. */
  time: number;
  /** Docker's own nanosecond time, where it sent one. Tells replayed events apart. */
  timeNano?: number;
}

export interface HostContainers {
  /**
   * Creates and starts the server's container. A container left behind under
   * the server's name is removed and the deploy tried once more.
   */
  deploy(server: ServerRef, spec: ContainerSpec): Promise<DeployedContainer>;
  /** null when there is no such container. Any other failure is thrown. */
  inspect(containerId: string): Promise<ContainerInspection | null>;
  /**
   * The env the container was made with beyond its image's own: each
   * variable as Docker keeps it ("NAME=value"), without those the image's
   * configuration sets to the same. A container's env never changes. null
   * when there is no such container. Any other failure is thrown.
   */
  givenEnv(containerId: string): Promise<string[] | null>;
  start(containerId: string): Promise<void>;
  stop(containerId: string, timeoutSeconds: number): Promise<void>;
  remove(containerId: string, how: ContainerRemoval): Promise<void>;
  /** Every container on the host, the panel's or not. */
  list(options?: { all?: boolean }): Promise<ContainerSummary[]>;
  /** The running containers that carry a server's labels. */
  listRunningServers(): Promise<RunningServerContainer[]>;
  pullImage(image: string): Promise<void>;
  /** Types one line into the server's console. */
  sendLine(containerId: string, line: string): Promise<void>;
  tailLogs(containerId: string, lines: number): Promise<LogEntry[]>;
  /**
   * Follows the log, starting with its last `tail` lines. `onEnd` runs once
   * when Docker ends the stream; nothing is re-opened. Rejects if the log
   * cannot be opened.
   */
  followLogs(
    containerId: string,
    options: { tail: number },
    sink: { onLine(line: LogLine): void; onEnd(reason: string): void },
  ): Promise<StreamHandle>;
  metrics(containerId: string): Promise<ContainerMetrics>;
  followMetrics(
    containerId: string,
    sink: {
      onMetrics(metrics: ContainerMetrics): void;
      onError(err: unknown): void;
      onEnd(): void;
    },
  ): Promise<StreamHandle>;
  /**
   * Reports the host's container events. Resolves once it is listening and
   * keeps listening across a dropped connection; rejects if the host cannot
   * be asked right now.
   */
  watchEvents(sink: {
    onEvent(event: HostContainerEvent): void;
    onError(err: unknown): void;
  }): Promise<StreamHandle>;
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

export type PortCheck =
  | { status: "free" }
  /** A container publishes it, or something on the host listens on it. */
  | { status: "taken"; by: "container" | "listener"; container?: string }
  /** The host could not be asked. Says nothing about the port. */
  | { status: "unknown"; reason: string };

export interface PortCheckOptions {
  ignoreContainerId?: string;
  quick?: boolean;
  protocol?: "tcp" | "udp";
}

export interface HostPorts {
  /**
   * Is this port free on the host? The same number over TCP and over UDP are
   * two ports.
   * @param options.ignoreContainerId a container whose own use of the port
   *   does not count (the server's own, when its settings are saved again)
   * @param options.protocol the port's protocol; TCP when not said. A node
   *   whose runner is older than PORT_UDP_PROTOCOL says "unknown" over UDP.
   */
  check(port: number, options?: PortCheckOptions): Promise<PortCheck>;
}

// ---------------------------------------------------------------------------
// The server's folder
// ---------------------------------------------------------------------------

export interface HostServerDir {
  /**
   * Creates the folder of a new server and hands it to the game's user. Never
   * takes over a folder of the older naming: a server's start does that, for
   * a server that may use it (see LocalHostDeps.olderFolder). A folder that is
   * there already under the new server's name (a deleted server left it) is
   * moved aside under a name no server can have, logged, and named in the
   * answer (for the one who creates the server); it is never used or removed.
   */
  ensure(server: ServerRef): Promise<{ movedAside: string | null }>;
  /** Bytes in the folder. 0 if there is none. */
  size(server: ServerRef): Promise<number>;
  remove(server: ServerRef): Promise<void>;
  /**
   * Where the folder is on the host's disk and whether it is there. `folder`
   * is its name inside the host's data directory. For a program on the same
   * machine that is handed the data directory, and for messages.
   */
  locate(server: ServerRef): Promise<{ path: string; folder: string; exists: boolean }>;
}

// ---------------------------------------------------------------------------
// Files (the file manager)
// ---------------------------------------------------------------------------

export interface FileNode {
  name: string;
  /** Relative to the server's folder, in the host's own notation. */
  path: string;
  isDirectory: boolean;
  size: number;
  /** Milliseconds since the epoch. */
  modifiedAt: number;
  children?: FileNode[];
  /**
   * A folder not all of whose entries are listed: a file tree holds no more
   * than its budget (limits.ts).
   */
  truncated?: boolean;
}

/**
 * Who a file that goes between the panel and a node is for: a user (who,
 * where known), or work the panel does itself. A host that moves files over
 * a connection counts its transfers by it; this machine's has none and
 * takes no notice of it.
 */
export interface TransferFor {
  userId?: string;
  /** Work the panel started itself (a modpack handed to a new server), not a user's. */
  panelWork?: boolean;
}

export interface HostFiles {
  tree(server: ServerRef): Promise<FileNode[]>;
  read(server: ServerRef, path: string): Promise<{ content: string; size: number }>;
  write(server: ServerRef, path: string, content: string): Promise<void>;
  remove(server: ServerRef, path: string): Promise<void>;
  upload(server: ServerRef, path: string, data: Uint8Array, by?: TransferFor): Promise<void>;
  /** The same for a file that arrives as a stream: never held whole in memory. */
  uploadStream(server: ServerRef, path: string, data: ReadableStream<Uint8Array>, by?: TransferFor): Promise<void>;
  move(server: ServerRef, from: string, to: string): Promise<void>;
  download(
    server: ServerRef,
    path: string,
    by?: TransferFor,
  ): Promise<{ stream: ReadableStream<Uint8Array>; filename: string; size: number }>;
  downloadZip(
    server: ServerRef,
    path: string,
    by?: TransferFor,
  ): Promise<{ stream: ReadableStream<Uint8Array>; filename: string }>;
}

// ---------------------------------------------------------------------------
// Text files that are never reached through a link
// ---------------------------------------------------------------------------

export type TextFileRead =
  | { status: "ok"; content: string }
  | { status: "missing" }
  /** A link is in its place or on the way to it. It is not followed. */
  | { status: "not-plain" }
  | { status: "too-large" };

export type TextFileWrite =
  | { status: "ok" }
  | { status: "missing" }
  | { status: "not-plain" }
  | { status: "too-large" };

export interface TextFileQuery {
  /** Folder inside the server's folder, forward slashes; "" for the folder itself. */
  folder: string;
  /** How many levels below `folder` are looked into. */
  depth: number;
  /** Lower-case extensions without the dot. */
  extensions: string[];
  /** Files in `folder` itself are left out; only those in folders below count. */
  skipTopLevel?: boolean;
  /** Larger files are not listed. */
  maxBytes: number;
  /** Stop after this many matching files were looked at. */
  limit: number;
}

export interface FoundTextFile {
  /** Inside the server's folder, with forward slashes */
  path: string;
  size: number;
}

/**
 * The configuration files of a server. Mods and plugins write these folders,
 * so a link in them is never followed.
 */
export interface HostTextFiles {
  read(server: ServerRef, path: string, options?: { maxBytes?: number }): Promise<TextFileRead>;
  /** Replaces the text of a file that is there. Creates nothing. */
  write(
    server: ServerRef,
    path: string,
    text: string,
    options?: { maxBytes?: number },
  ): Promise<TextFileWrite>;
  /**
   * Creates a file directly in the server's folder (and the folder, if the
   * server has none yet). Fails if anything has that name already.
   */
  create(
    server: ServerRef,
    name: string,
    text: string,
    owner?: { uid: number; gid: number },
  ): Promise<void>;
  /** `counted`: how many matching files were looked at, listed or too large. */
  find(server: ServerRef, query: TextFileQuery): Promise<{ files: FoundTextFile[]; counted: number }>;
}

// ---------------------------------------------------------------------------
// Add-ons
// ---------------------------------------------------------------------------

export type AddonKind = "mods" | "plugins" | "datapacks";

export interface AddonFile {
  name: string;
  filename: string;
  size: number;
  /** Milliseconds since the epoch. */
  modifiedAt: number;
  enabled: boolean;
}

export interface HostAddons {
  list(server: ServerRef, kind: AddonKind): Promise<AddonFile[]>;
  upload(server: ServerRef, kind: AddonKind, filename: string, data: Uint8Array, by?: TransferFor): Promise<AddonFile>;
  /**
   * The same, from a stream that is read one piece after the other and never
   * held whole: at most ADDON_MAX_BYTES. The add-on takes its name once all
   * of it is written; one that fails leaves the one before as it was. The
   * stream is let go of however the call ends.
   */
  uploadStream(
    server: ServerRef,
    kind: AddonKind,
    filename: string,
    data: ReadableStream<Uint8Array>,
    by?: TransferFor,
  ): Promise<AddonFile>;
  remove(server: ServerRef, kind: AddonKind, filename: string): Promise<void>;
  setEnabled(server: ServerRef, kind: AddonKind, filename: string, enabled: boolean): Promise<void>;
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

export type BackupComponent = "world" | "config" | "mods" | "plugins" | "datapacks";

export interface BackupArchive {
  /** Where the archive is, relative to the host's backup directory. */
  location: string;
  size: number;
}

export interface BackupContents {
  /** The files of each component, at most ANALYSE_MAX_NAMES in all. */
  components: Record<BackupComponent, string[]>;
  /** True when files were left out of `components`. The totals count them all. */
  truncated: boolean;
  totalFiles: number;
  totalSize: number;
}

export interface ImportedArchive extends BackupArchive {
  /** The name it is stored under: a .zip becomes a .tar.gz. */
  storedFilename: string;
  components: BackupComponent[];
}

export interface BackupProgress {
  percent: number;
  message: string;
}

/** A backup operation that runs in a process of its own. */
export type BackupJob =
  | { type: "backup:create"; server: ServerRef; filename: string; components: BackupComponent[] }
  | { type: "backup:restore"; server: ServerRef; location: string; components: BackupComponent[] }
  | { type: "backup:import"; staged: string; filename: string }
  /**
   * A world zip uploaded in pieces, turned into a .tar.gz laid out as a
   * server's world. `staged`: the upload's plain name in the panel's
   * `.uploads-in-pieces`; `into`: a restore copy's place in the backup
   * directory. Only on the panel's machine: a node refuses it.
   */
  | { type: "world:convert"; staged: string; into: string };

export type BackupJobResult =
  /**
   * `sha256`: SHA-256 (lowercase hex) of the archive's bytes as the job
   * wrote them. A host of before says none.
   */
  | ({ type: "backup:create"; sha256?: string } & BackupArchive)
  | { type: "backup:restore" }
  | ({ type: "backup:import" } & ImportedArchive)
  /** `unpacked`: the bytes the world unpacks to, the entries of the zip it keeps. */
  | { type: "world:convert"; location: string; size: number; unpacked: number };

export interface HostBackups {
  /** Packs the chosen components of the server's folder into `<server id>/<filename>`. */
  create(
    server: ServerRef,
    options: { filename: string; components: BackupComponent[] },
  ): Promise<BackupArchive>;
  /** Unpacks an archive into the server's folder: all of it, or only `components`. */
  restore(server: ServerRef, location: string, components?: BackupComponent[]): Promise<void>;
  /** Deleting what is not there is not an error. */
  remove(location: string): Promise<void>;
  analyse(location: string): Promise<BackupContents>;
  /** Size of the archive, or null if there is none. */
  size(location: string): Promise<number | null>;
  /** `length` bytes of the archive from `offset`; fewer at its end. */
  read(location: string, offset: number, length: number): Promise<Uint8Array>;
  /**
   * The archive as a stream, with its size: what a download, a share and a
   * copy to another host read. NOT_FOUND if there is none. `by` says whose
   * transfer it is, where the archive comes over a connection.
   */
  open(location: string, by?: TransferFor): Promise<{ stream: ReadableStream<Uint8Array>; size: number }>;
  /**
   * Stores an archive that arrives as a stream at `location`: a server's
   * archive ("<server id>/<file>") or a copy on its way into a restore
   * (paths.ts, restoreCopyLocation). It is put in place only once all of it
   * arrived (and, with `size`, exactly that many bytes), and never over an
   * archive that is there (REFUSED).
   */
  receive(
    location: string,
    stream: ReadableStream<Uint8Array>,
    options?: { size?: number; by?: TransferFor },
  ): Promise<BackupArchive>;
  /**
   * Takes an uploaded archive (`staged`, relative to the backup directory)
   * into the import folder. A .zip is converted to .tar.gz. An archive
   * uploaded in pieces waits there in the panel's store
   * (PanelStore.importUploads); a download is staged by stageStream.
   */
  importArchive(staged: string, filename: string): Promise<ImportedArchive>;
  /**
   * Stores a whole archive that arrives as one stream: a download of
   * `owner`'s, under `id` (a UUID the caller chose), in the import folder.
   * Refused (REFUSED) when the disk has not room for `size` bytes and the
   * margin a disk keeps, or when what the owner's uploads and downloads have
   * still to bring would pass what one upload may hold; TOO_LARGE past what
   * an upload may hold, or past `size`. With `grows` (a download that said no
   * size), `size` is the most it may bring: room is asked for as it arrives,
   * a step at a time, and it fails (REFUSED) where there is none.
   */
  stageStream(
    stream: ReadableStream<Uint8Array>,
    by: { owner: string; id: string; size: number; grows?: boolean },
  ): Promise<{ staged: string }>;
  /**
   * The downloads of `owner` in the import folder that are not imported (yet),
   * whole or arriving: their ids and sizes.
   */
  stagedDownloads(owner: string): Promise<Array<{ id: string; size: number }>>;
  /** Removes an upload or download in the import folder (`imports/…`). Removing what is gone is fine. */
  removeStaged(staged: string): Promise<void>;
  /**
   * Removes uploads and downloads in the import folder that were not imported
   * within `maxAgeMs`, and copies on their way into a restore that are older.
   * Says how many.
   */
  sweepStaged(maxAgeMs: number): Promise<number>;
  /**
   * Runs one operation in a process of its own and reports how far it is.
   * Rejects with the operation's error.
   */
  runJob(job: BackupJob, sink?: { onProgress(progress: BackupProgress): void }): Promise<BackupJobResult>;
}

// ---------------------------------------------------------------------------
// The host itself
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// A server's folder from one host to another (a move, design 6.7)
//
// The data goes source → panel → target: the source sends its folder as one
// stream, the panel hands it on, the target writes it into a folder of the
// move's own (".aethera-move-<move id>") and lists what it has. Only after
// the panel switched the record is it put in place as the server's folder.
// The source's folder is then set aside (".aethera-left-<move id>") and only
// removed once a user confirmed the move. Nothing here removes anything but
// those two folders of a move.
// ---------------------------------------------------------------------------

/**
 * What a folder holds, as two hosts compare it: every entry in one order
 * (names sorted in each folder, a folder before what is in it), links as
 * links, never followed.
 */
export interface FolderListing {
  files: number;
  folders: number;
  links: number;
  /** Entries that are none of the above (a socket, a pipe, a device): never sent. */
  others: number;
  /** Bytes in the files. */
  bytes: number;
  /**
   * SHA-256 (hex) over one line per entry, in order:
   * `JSON.stringify([path, "f", size, sha256])`, `[path, "d"]` or
   * `[path, "l", target]`, each followed by "\n". Paths relative, with "/".
   */
  digest: string;
  /**
   * The same digest for each entry at the top of the folder (with what is
   * below it), so a difference can be named. At most LISTING_PARTS_MAX; none
   * for a folder with more entries at its top.
   */
  parts: { name: string; digest: string }[];
  /**
   * Entries that do not belong to the game's user (1000:1000); null where
   * the host cannot tell (it does not run as root).
   */
  foreign: number | null;
}

export interface HostTransfer {
  /**
   * Marks the server's folder (as listServer finds it) for move `moveId`:
   * writes `.aethera-move` (paths.ts, MOVE_MARKER) in it, in one step, in
   * place of a mark that is there. The mark is listed and copied with the
   * folder; setAside and withdrawPlaced act only on a folder that carries the
   * move's own, and a start does not make an empty folder for a server whose
   * marked files a move set aside. NOT_FOUND if the server has no folder (none
   * is made); REFUSED if something that is not a plain file has the mark's name.
   */
  markServer(moveId: string, server: ServerRef): Promise<void>;
  /**
   * Takes the mark of move `moveId` out of the server's folder again, once
   * the move is confirmed: only a plain file that holds that move's own mark
   * (naming the server). Another move's mark, or anything else of the mark's
   * name, is left as it is. No folder, or no mark in it: not an error.
   */
  unmarkServer(moveId: string, server: ServerRef): Promise<void>;
  /** Lists the server's folder (move step 3). NOT_FOUND if there is none. */
  listServer(server: ServerRef): Promise<FolderListing>;
  /**
   * The server's folder as one stream (an uncompressed tar in the order of
   * the listing), for the panel to hand on to receiveServer of another host.
   * A file that changes while it is sent fails the stream.
   */
  sendServer(server: ServerRef, by?: TransferFor): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null }>;
  /**
   * Writes a stream of sendServer into the folder of move `moveId`, which
   * must not be there yet. `expect` is what the source's listing said: more
   * entries or bytes are refused, and so is a receive (REFUSED, "Not enough
   * free space…") before anything is written when the disk has not room for
   * the bytes. On any failure the folder is
   * removed again.
   */
  receiveServer(
    moveId: string,
    stream: ReadableStream<Uint8Array>,
    options: { expect: { entries: number; bytes: number }; by?: TransferFor },
  ): Promise<{ entries: number; bytes: number }>;
  /** Lists what receiveServer wrote for the move (step 5). NOT_FOUND if there is none. */
  listReceived(moveId: string): Promise<FolderListing>;
  /**
   * Puts the move's folder in place as the server's folder. A folder there
   * already is moved aside under a name no server can have and named in the
   * answer; nothing is removed. NOT_FOUND when the move's folder is not there.
   */
  placeReceived(moveId: string, server: ServerRef): Promise<{ movedAside: string | null }>;
  /**
   * Takes the server's folder that placeReceived put in place back out and
   * removes it: the panel asks only for a move whose record says it placed
   * it. Not there: not an error. A folder there without the move's mark (by
   * now another server's) is left as it is: REFUSED, "The folder is not this
   * move's: …".
   */
  withdrawPlaced(moveId: string, server: ServerRef): Promise<void>;
  /** Removes what receiveServer wrote for the move. Not there: not an error. */
  discardReceived(moveId: string): Promise<void>;
  /**
   * Sets the folder `folder` (its name in the data directory, as locate says
   * it) aside as the move's: what stays on the source until the move is
   * confirmed. Done already: not an error. REFUSED when both are there, and
   * when the folder does not carry the move's mark (by now another server's):
   * "The folder is not this move's: …".
   */
  setAside(moveId: string, folder: string): Promise<void>;
  /** Puts what setAside set aside back as `folder`. Done already: not an error. REFUSED when both are there. */
  restoreAside(moveId: string, folder: string): Promise<void>;
  /** Bytes in what was set aside for the move, or null if nothing is. */
  asideSize(moveId: string): Promise<number | null>;
  /** Removes what was set aside for the move, after a user confirmed it. Not there: not an error. */
  removeAside(moveId: string): Promise<void>;
  /** Size and SHA-256 (hex) of a backup archive. NOT_FOUND if there is none. */
  checksumArchive(location: string): Promise<{ size: number; sha256: string }>;
}

export interface HostHealth {
  daemon: "connected" | "disconnected" | "reconnecting";
  circuit: "closed" | "open" | "half-open";
  activeStreams: number;
  pendingOperations: number;
}

/** Total and free bytes of the file system a directory is on. */
export interface DiskSpace {
  total: number;
  free: number;
}

/** What a host has room for, as it says right now. */
export interface HostCapacity {
  memory: { total: number; free: number };
  cores: number;
  /** null for a directory that is not there (or cannot be asked). */
  disk: { data: DiskSpace | null; backup: DiskSpace | null };
}

export interface HostSystem {
  /** Resolves if Docker answers. */
  ping(): Promise<void>;
  /** Seconds since the host booted. */
  uptimeSeconds(): Promise<number>;
  health(): Promise<HostHealth>;
  memory(): Promise<{ total: number; free: number }>;
  /** The data and backup directory with the bytes in them. */
  diskUsage(): Promise<{
    dataDir: { path: string; size: number };
    backupDir: { path: string; size: number };
  }>;
  /** Memory, cores and the free space of the data and backup directory. */
  capacity(): Promise<HostCapacity>;
}

export interface Host {
  /** "local" for the machine the panel runs on. */
  readonly id: string;
  containers: HostContainers;
  ports: HostPorts;
  serverDir: HostServerDir;
  files: HostFiles;
  textFiles: HostTextFiles;
  addons: HostAddons;
  backups: HostBackups;
  system: HostSystem;
  transfer: HostTransfer;
  routing: HostRouting;
  firewall: HostFirewall;
}

// ---------------------------------------------------------------------------
// The panel's own store
// ---------------------------------------------------------------------------

export interface PieceUploadRecord {
  /** What the upload is for; the core knows nothing of its kinds. */
  target: { kind: string; id: string };
  purpose: string;
  /** The declared total size in bytes. */
  size: number;
}

/**
 * How many uploads a user may have open. An upload is open while a piece of it
 * arrived within `idleMs`, or while it is one of `alsoOpen()`. That list is
 * asked for in the owner's turn, so what a call before registered is counted.
 */
export interface OpenUploadLimits {
  maxOpen: number;
  idleMs: number;
  alsoOpen: () => readonly string[];
  /**
   * Finished files kept for the user until they are taken: each takes one of
   * the user's places. When a new upload (or a finish of an idle one) finds
   * the places taken only because of them, the oldest are let go of to make
   * room for it; open uploads are never. Asked in the owner's turn.
   */
  kept?: {
    /** Their ids, oldest first. */
    ids(): Promise<readonly string[]>;
    letGo(id: string): Promise<void>;
  };
}

/**
 * Files that arrive in pieces, each under the id of its upload (a UUID) and the
 * user it belongs to. The first piece fixes target, purpose and size.
 */
export interface PieceUploads {
  /**
   * One piece at `offset` (offset 0 starts the upload; any other offset must be
   * the size the file has, else UploadOffsetError). Says the size after the
   * piece. TooManyUploadsError for an upload that is not open when the user
   * has `maxOpen` others open; TOO_LARGE beyond the declared size or when that
   * is beyond `max`; REFUSED if `record` differs from the first piece's, or
   * when an upload that is not open comes and the disk cannot take the rest
   * of it with room to spare; NOT_FOUND for a later piece of an upload that
   * is not there.
   */
  append(
    owner: string,
    uploadId: string,
    offset: number,
    data: Uint8Array,
    record: PieceUploadRecord,
    limits: OpenUploadLimits & { max: number },
  ): Promise<number>;
  /**
   * Runs `start` in the owner's turn, the one a piece takes that opens an
   * upload, once the upload may be open: TooManyUploadsError when it is not
   * open now and the user has `maxOpen` others open. What `start` adds to
   * `alsoOpen()` is counted by every call after it.
   */
  admit<T>(owner: string, uploadId: string, limits: OpenUploadLimits, start: () => Promise<T>): Promise<T>;
  /**
   * Refuses, before any of it is sent, an upload of `bytes` that its first
   * piece would be refused for: what its user has promised already, or the
   * room on the disk. It promises nothing: the first piece is asked again.
   */
  assertFits(owner: string, bytes: number): Promise<void>;
  /** The record and what has arrived; null if there is no such upload. */
  get(owner: string, uploadId: string): Promise<(PieceUploadRecord & { arrived: number }) | null>;
  /**
   * Every upload the user has here, open or not, until it is removed or
   * swept: its declared size, or for one without a record that can be read,
   * what has arrived of it.
   */
  list(owner: string): Promise<Array<{ uploadId: string; size: number }>>;
  /** The staged file as a stream. NOT_FOUND if there is none. */
  open(owner: string, uploadId: string): Promise<ReadableStream<Uint8Array>>;
  /** The staged file's plain name in its folder (for the backup worker). */
  fileName(owner: string, uploadId: string): string;
  /**
   * Counts an upload that has arrived whole as open from now on, as a piece
   * that arrived now would: one kept for another finish after a hand-over
   * that took long. One that has not arrived whole, or is gone, is left as
   * it is.
   */
  touch(owner: string, uploadId: string): Promise<void>;
  /**
   * Runs `work` in the owner's turn: the one every first piece, admit and
   * letting go of a kept file of that owner's takes, in every store. `work`
   * may not wait for an upload's turn.
   */
  inOwnerTurn<T>(owner: string, work: () => Promise<T>): Promise<T>;
  /** Removing what is gone is fine. */
  remove(owner: string, uploadId: string): Promise<void>;
  /** Removes uploads older than `maxAgeMs`, finished or not. Says how many files. */
  sweepStaged(maxAgeMs: number): Promise<number>;
}

/** A zip for a template of a CloudNet network, checked whole (local/template-zip.ts). */
export interface TemplateZip {
  /** Its files, each a path inside the template, with the bytes it unpacks to. */
  files: Array<{ path: string; size: number }>;
  /** The folders in it that hold nothing. */
  folders: string[];
  /** What all its files unpack to. */
  bytes: number;
  /** The file `files[index]`, unpacked as it is read; one that is not the size it said fails. */
  open(index: number): Promise<ReadableStream<Uint8Array>>;
  close(): void;
}

/**
 * What the panel keeps on its own machine without it belonging to a server:
 * the files users upload, and modpack files on their way into a new server.
 *
 * It is not part of a host, a node has neither. It is host code all the same,
 * because it is code that reads and writes a directory of the machine.
 */
export interface PanelStore {
  /** Files users uploaded, each under one plain file name. */
  uploads: {
    /**
     * Puts an upload of `userUploads` that has arrived whole in place as the
     * file `name`, without a copy. False if nothing of it is there (any more).
     */
    take(owner: string, uploadId: string, name: string): Promise<boolean>;
    /** Whether there is such a file. */
    has(name: string): Promise<boolean>;
    /** Fails with NOT_FOUND if there is no such file. */
    open(name: string): Promise<ReadableStream<Uint8Array>>;
    /** Removing what is gone is fine. */
    remove(name: string): Promise<void>;
    /**
     * The files under a name the panel makes (`upload-<uuid>`) that were last
     * written more than `maxAgeMs` ago. Nothing else of the folder is named.
     */
    olderThan(maxAgeMs: number): Promise<string[]>;
  };
  /**
   * Files for `uploads` on their way in pieces, in a folder of the upload
   * directory itself: that may be a disk of its own; see PieceUploads.
   */
  userUploads: PieceUploads;
  /** Uploads that arrive in pieces, for any target; see PieceUploads. */
  pieceUploads: PieceUploads;
  /** The zip of an upload in `pieceUploads`: checked, then open to be read. A JobInputError for one that is refused. */
  templateZip(owner: string, uploadId: string): Promise<TemplateZip>;
  /**
   * Backup archives uploaded in pieces to be imported, in the import folder
   * of the backup directory (`imports/<fileName>`), where the import takes
   * them from without a copy; see PieceUploads.
   */
  importUploads: PieceUploads;
  /**
   * Modpack files uploaded in pieces, in the modpack folder of the data
   * directory, where `packs` reads and keeps them; see PieceUploads.
   */
  packUploads: PieceUploads;
  /** Modpack files, each under the id of its upload (a UUID), as packUploads stages them. */
  packs: {
    /** Removes files older than `maxAgeMs`, finished or not. Says how many. */
    sweepStaged(maxAgeMs: number): Promise<number>;
    /**
     * The text of modrinth.index.json in the file as far as it has arrived,
     * read without reading the rest; null if there is no such upload. Fails
     * for a file that is no .mrpack, and TOO_LARGE for an index over 1 MiB.
     */
    stagedIndex(uploadId: string, owner: string): Promise<string | null>;
    /** Keeps a file that has arrived until a server takes it. */
    keep(uploadId: string, owner: string): Promise<void>;
    /** The ids of the files kept for `owner`, the oldest first. */
    kept(owner: string): Promise<string[]>;
    /** A kept file as a stream, or null if there is none. */
    open(uploadId: string, owner: string): Promise<ReadableStream<Uint8Array> | null>;
    /** Removing what is gone is fine. */
    remove(uploadId: string, owner: string): Promise<void>;
  };
}
