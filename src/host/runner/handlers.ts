import type { RunningJobs } from "./jobs";
import { HostError, errorCode } from "../errors";
import { checkAddonUpload } from "../guard";
import { ADDON_MAX_BYTES, LOG_TAIL_MAX_LINES, uploadMaxBytes } from "../limits";
import { withoutHostPaths } from "../paths";
import { ANSWER_MAX_BYTES, isStreamId, PROTOCOL, TRANSFER_MAX_BYTES, type OrderType } from "../protocol/messages";
import { ADDONS_MAX, AETHERA_LABEL, FILE_TREE_MAX_NODES } from "../protocol/results";
import type {
  BackupJob,
  BackupProgress,
  ContainerMetrics,
  FileNode,
  Host,
  LogEntry,
  LogLine,
  StreamHandle,
} from "../types";
import { keepAnnouncement } from "./address";
import type { StateStore } from "./state";
import { RUNNER_VERSION } from "./version";
import { serverHardening } from "../rules/hardening";

/**
 * What the runner does for each order of the fixed list: it calls the same
 * function of the host interface the panel's local host has, on the node's
 * host behind the guard (guard.ts), which checks every argument again and
 * refuses a container that is not a server's, a spec asking for more than a
 * server's container may have, and anything out of range. An order names a
 * server, never a path: the host works out the server's folder itself.
 *
 * The arguments of an order are its own small object; one with a field more
 * or less is refused here, before the host is asked.
 */

export type Handlers = Record<OrderType, (args: unknown) => Promise<unknown>>;

/** Where a followed log or metrics are fed, until the stream is stopped. */
export interface StreamFeed {
  line(line: LogLine): void;
  sample(metrics: ContainerMetrics): void;
  /** How far a backup job is; only the latest is kept until the next push. */
  progress(progress: BackupProgress): void;
  end(reason: string): void;
}

export interface RunnerStreamsApi {
  /** Opens a stream under the panel's id. Rejects if it cannot be opened. */
  open(id: string, start: (feed: StreamFeed) => Promise<StreamHandle>): Promise<void>;
  stop(id: string): void;
}

/** Files to and from the panel, in pieces (transfer.ts). */
export interface RunnerTransfersApi {
  /** What the panel sends under `id`, fetched as the stream is read; `abort` lets go of it unread. */
  receive(
    id: string,
    options: { maxBytes: number; size?: number },
  ): { stream: ReadableStream<Uint8Array>; done: Promise<unknown>; abort?: () => void };
  /** Sends `source` under `id`; resolves once the panel took all of it. */
  send(id: string, source: ReadableStream<Uint8Array>, options: { maxBytes: number; size?: number }): Promise<unknown>;
  /** How many transfers are open now. */
  readonly count?: number;
}

/** The runner's image and its update (self-update.ts). */
export interface UpdaterApi {
  selfImage(): Promise<string | null>;
  update(image: string): Promise<{ state: "current" | "updating" }>;
  lastFailure(): Promise<{ image: string; error: string } | null>;
}

export interface AutonomyApi {
  /** Takes the panel's list of what to do alone (checked there), and keeps it on disk. */
  setList(list: unknown): Promise<void>;
}

function refuse(message: string): never {
  throw new HostError("REFUSED", message);
}

/** The arguments of an order: an object with exactly these fields. */
function args(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("The arguments are not an object");
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!required.includes(key) && !optional.includes(key)) refuse(`This order does not take "${key.slice(0, 64)}"`);
  }
  for (const key of required) if (!(key in o)) refuse(`This order needs "${key}"`);
  return o;
}

function stream(value: unknown): string {
  if (!isStreamId(value)) refuse("Not a stream id");
  return value;
}

const TRANSFER_ID = /^[A-Za-z0-9_-]{22}$/;

function transfer(value: unknown): string {
  if (typeof value !== "string" || !TRANSFER_ID.test(value)) refuse("Not a transfer");
  return value;
}

/** A size an order names, if it names one. */
function size(value: unknown): { size?: number } {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) refuse("Not a size");
  return { size: value };
}

/**
 * The first `limit` bytes of a stream, then its end: a file that grows while
 * it is sent (a log) is sent as long as it was when the download began.
 */
function atMost(source: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let left = limit;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (left <= 0) {
        controller.close();
        await reader.cancel().catch(() => {});
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      const part = value.byteLength > left ? value.subarray(0, left) : value;
      left -= part.byteLength;
      controller.enqueue(part);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** All of a stream, at most `max` bytes. */
async function whole(source: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = source.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new HostError("TOO_LARGE", "More than may be taken at once");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/**
 * A file tree as an answer may hold it: at most `maxNodes` entries and
 * about `maxBytes` of JSON, the levels nearest the top first. Each path is
 * its folder's path, a slash and its name, whatever the host's own notation.
 */
export function fitTree(nodes: FileNode[], limits: { maxNodes: number; maxBytes: number }): FileNode[] {
  const kept = new Set<FileNode>();
  let bytes = 2;
  const queue: FileNode[] = [...nodes];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    // The entry, a comma, and the room its list of entries takes.
    const cost = Buffer.byteLength(JSON.stringify({ ...node, children: undefined })) + 16;
    if (kept.size >= limits.maxNodes || bytes + cost > limits.maxBytes) break;
    kept.add(node);
    bytes += cost;
    if (node.children) queue.push(...node.children);
  }
  const level = (list: FileNode[], parent: string): FileNode[] =>
    list
      .filter((node) => kept.has(node))
      .map((node) => {
        const path = parent ? `${parent}/${node.name}` : node.name;
        const { children, ...rest } = node;
        if (!children) return { ...rest, path };
        const kept = level(children, path);
        // A folder some of whose entries were left out says so.
        return kept.length < children.length ? { ...rest, path, children: kept, truncated: true } : { ...rest, path, children: kept };
      });
  return level(nodes, "");
}

/** Of a log, the newest lines whose JSON fits in an answer (with room to spare). */
/**
 * A sample as the panel takes it: numbers only. Docker's first sample of a
 * container has nothing before it to compare with, and its CPU use comes out
 * as no number at all; that is 0 here.
 */
export function finiteMetrics(m: ContainerMetrics): ContainerMetrics {
  const num = (v: number, max: number) => (Number.isFinite(v) ? Math.min(Math.max(v, 0), max) : 0);
  const whole = (v: number, max: number) => Math.round(num(v, max));
  return {
    time: whole(m.time, Number.MAX_SAFE_INTEGER) || Date.now(),
    cpu: { percent: num(m.cpu.percent, 409_600), cores: whole(m.cpu.cores, 4096) },
    memory: {
      usedBytes: whole(m.memory.usedBytes, Number.MAX_SAFE_INTEGER),
      limitBytes: whole(m.memory.limitBytes, Number.MAX_SAFE_INTEGER),
      percent: num(m.memory.percent, 100_000),
    },
  };
}

/**
 * Only Aethera's own labels go to the panel: what an image or Docker adds
 * besides them (a maintainer, a build date) is none of its business.
 */
export function ownLabels(labels: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(labels ?? {}).filter(([name]) => AETHERA_LABEL.test(name)));
}

export function fitLog(entries: LogEntry[], maxBytes = ANSWER_MAX_BYTES - 64 * 1024): LogEntry[] {
  let total = 2;
  let from = entries.length;
  while (from > 0) {
    const size = Buffer.byteLength(JSON.stringify(entries[from - 1])) + 1;
    if (total + size > maxBytes) break;
    total += size;
    from--;
  }
  return from === 0 ? entries : entries.slice(from);
}

export function createHandlers(ctx: {
  host: Host;
  streams?: RunnerStreamsApi;
  autonomy?: AutonomyApi;
  transfers?: RunnerTransfersApi;
  /** The backup jobs under way (see jobs.ts): `host` counts them, the panel asks for them. */
  jobs?: RunningJobs;
  /** The runner's state: where an address the panel announces is kept (address.ts). */
  store?: StateStore;
  /** Its own image, and replacing itself with another (self-update.ts); none outside a container. */
  updater?: UpdaterApi;
  log?: (line: string) => void;
}): Handlers {
  const { host } = ctx;
  const c = host.containers;
  const streams = () => ctx.streams ?? refuse("This runner does not follow anything");
  const transfers = () => ctx.transfers ?? refuse("This runner moves no files");

  /** Something the panel sends, handed to `take`; let go of whatever `take` did with it. */
  async function receiving<T>(
    id: string,
    options: { maxBytes: number; size?: number },
    take: (stream: ReadableStream<Uint8Array>) => Promise<T>,
  ): Promise<T> {
    const incoming = transfers().receive(id, options);
    try {
      const result = await take(incoming.stream);
      await incoming.done;
      return result;
    } finally {
      incoming.abort?.();
    }
  }

  return {
    "node.version": async (a) => {
      args(a, []);
      const [image, failed] = await Promise.all([
        ctx.updater?.selfImage().catch(() => null) ?? null,
        ctx.updater?.lastFailure().catch(() => null) ?? null,
      ]);
      return {
        version: RUNNER_VERSION,
        protocol: PROTOCOL,
        ...(image ? { image } : {}),
        ...(failed ? { updateFailed: failed } : {}),
      };
    },
    "node.update": async (a) => {
      const o = args(a, ["image"]);
      if (!ctx.updater) refuse("This runner cannot update itself: update it by hand (the install command with --update)");
      if (typeof o.image !== "string") refuse("Not an image");
      // Replacing the runner's container ends what runs in it: a backup
      // worker half-way through a restore, or files half-way copied.
      const jobs = ctx.jobs?.list() ?? { restores: [], creates: [] };
      if (jobs.restores.length + jobs.creates.length > 0) {
        refuse(
          `A backup is being restored or made on this node (${jobs.restores.length + jobs.creates.length}): update the runner once it has ended`,
        );
      }
      if ((ctx.transfers?.count ?? 0) > 0) {
        refuse("Files are being copied to or from this node (a move, a backup copy or a download): update the runner once that has ended");
      }
      return ctx.updater.update(o.image);
    },
    "node.capacity": async (a) => {
      args(a, []);
      return host.system.capacity();
    },
    "node.uptime": async (a) => {
      args(a, []);
      return { uptimeSeconds: await host.system.uptimeSeconds() };
    },
    "node.hardening": async (a) => {
      args(a, []);
      return { on: serverHardening() };
    },
    "node.autonomy": async (a) => {
      const o = args(a, ["list"]);
      if (!ctx.autonomy) refuse("This runner does not act alone");
      await ctx.autonomy.setList(o.list);
    },
    "routing.apply": async (a) => host.routing.apply(args(a, ["wish"]).wish as never),
    "routing.status": async (a) => {
      args(a, []);
      return host.routing.status();
    },
    "routing.restartRouter": async (a) => {
      args(a, []);
      return host.routing.restartRouter();
    },
    "firewall.status": async (a) => {
      args(a, []);
      return host.firewall.status();
    },
    "node.announce": async (a) => {
      const o = args(a, ["announcement"]);
      const store = ctx.store ?? refuse("This runner keeps no address of the panel");
      let kept: ReturnType<typeof keepAnnouncement>;
      try {
        kept = keepAnnouncement(store.state, o.announcement);
      } catch (err) {
        refuse(err instanceof Error ? err.message : String(err));
      }
      // Nothing is awaited between the check and the change: it is made to
      // the state it was checked against.
      await store.update(() => kept.state);
      const { url, generation } = kept.announcement;
      const { panelUrl } = kept.state;
      ctx.log?.(
        url === panelUrl
          ? `The panel announced the address this runner talks to, ${url} (generation ${generation}).`
          : `The panel announced another address, ${url} (generation ${generation}): kept, to try when ${panelUrl} stops answering.`,
      );
    },

    "containers.deploy": async (a) => {
      const o = args(a, ["server", "spec"]);
      return c.deploy(o.server as never, o.spec as never);
    },
    "containers.inspect": async (a) => {
      const found = await c.inspect(args(a, ["containerId"]).containerId as string);
      return found && { ...found, labels: ownLabels(found.labels) };
    },
    "containers.givenEnv": async (a) => c.givenEnv(args(a, ["containerId"]).containerId as string),
    "containers.start": async (a) => {
      await c.start(args(a, ["containerId"]).containerId as string);
    },
    "containers.stop": async (a) => {
      const o = args(a, ["containerId", "timeoutSeconds"]);
      await c.stop(o.containerId as string, o.timeoutSeconds as number);
    },
    "containers.remove": async (a) => {
      const o = args(a, ["containerId", "how"]);
      await c.remove(o.containerId as string, o.how as never);
    },
    "containers.list": async (a) => {
      const o = args(a, [], ["all"]);
      return c.list(o.all === undefined ? undefined : { all: o.all as boolean });
    },
    "containers.listRunningServers": async (a) => {
      args(a, []);
      return (await c.listRunningServers()).map((one) => ({ ...one, labels: ownLabels(one.labels) }));
    },
    "containers.pullImage": async (a) => {
      await c.pullImage(args(a, ["image"]).image as string);
    },
    "containers.sendLine": async (a) => {
      const o = args(a, ["containerId", "line"]);
      await c.sendLine(o.containerId as string, o.line as string);
    },
    "containers.tailLogs": async (a) => {
      const o = args(a, ["containerId", "lines"]);
      if (typeof o.lines !== "number" || o.lines > LOG_TAIL_MAX_LINES) refuse("Not a number of lines");
      return fitLog(await c.tailLogs(o.containerId as string, o.lines));
    },
    "containers.metrics": async (a) => finiteMetrics(await c.metrics(args(a, ["containerId"]).containerId as string)),
    "containers.followLogs": async (a) => {
      const o = args(a, ["stream", "containerId", "tail"]);
      await streams().open(stream(o.stream), (feed) =>
        c.followLogs(o.containerId as string, { tail: o.tail as number }, {
          onLine: (line) => feed.line(line),
          onEnd: (reason) => feed.end(reason),
        }),
      );
    },
    "containers.followMetrics": async (a) => {
      const o = args(a, ["stream", "containerId"]);
      await streams().open(stream(o.stream), (feed) =>
        c.followMetrics(o.containerId as string, {
          onMetrics: (metrics) => feed.sample(finiteMetrics(metrics)),
          onError: (err) => feed.end(withoutHostPaths(err instanceof Error ? err.message : String(err)).slice(0, 400)),
          onEnd: () => feed.end("The metrics ended"),
        }),
      );
    },
    "stream.stop": async (a) => {
      streams().stop(stream(args(a, ["stream"]).stream));
    },

    "ports.check": async (a) => {
      const o = args(a, ["port"], ["ignoreContainerId", "quick"]);
      const options: { ignoreContainerId?: string; quick?: boolean } = {};
      if (o.ignoreContainerId !== undefined) options.ignoreContainerId = o.ignoreContainerId as string;
      if (o.quick !== undefined) options.quick = o.quick as boolean;
      return host.ports.check(o.port as number, options);
    },

    "serverDir.ensure": async (a) => {
      await host.serverDir.ensure(args(a, ["server"]).server as never);
    },
    "serverDir.size": async (a) => host.serverDir.size(args(a, ["server"]).server as never),
    "serverDir.remove": async (a) => {
      await host.serverDir.remove(args(a, ["server"]).server as never);
    },

    "textFiles.read": async (a) => {
      const o = args(a, ["server", "path"], ["options"]);
      return host.textFiles.read(o.server as never, o.path as string, o.options as never);
    },
    "textFiles.write": async (a) => {
      const o = args(a, ["server", "path", "text"], ["options"]);
      return host.textFiles.write(o.server as never, o.path as string, o.text as string, o.options as never);
    },
    "textFiles.create": async (a) => {
      const o = args(a, ["server", "name", "text"], ["owner"]);
      await host.textFiles.create(o.server as never, o.name as string, o.text as string, o.owner as never);
    },
    "textFiles.find": async (a) => {
      const o = args(a, ["server", "query"]);
      return host.textFiles.find(o.server as never, o.query as never);
    },

    "files.tree": async (a) =>
      fitTree(await host.files.tree(args(a, ["server"]).server as never), {
        maxNodes: FILE_TREE_MAX_NODES,
        maxBytes: ANSWER_MAX_BYTES - 64 * 1024,
      }),
    "files.read": async (a) => {
      const o = args(a, ["server", "path"]);
      return host.files.read(o.server as never, o.path as string);
    },
    "files.write": async (a) => {
      const o = args(a, ["server", "path", "content"]);
      await host.files.write(o.server as never, o.path as string, o.content as string);
    },
    "files.remove": async (a) => {
      const o = args(a, ["server", "path"]);
      await host.files.remove(o.server as never, o.path as string);
    },
    "files.move": async (a) => {
      const o = args(a, ["server", "from", "to"]);
      await host.files.move(o.server as never, o.from as string, o.to as string);
    },
    "files.upload": async (a) => {
      const o = args(a, ["server", "path", "transfer"], ["size"]);
      const id = transfer(o.transfer);
      // Written to a new file and put in place once all of it arrived whole.
      await receiving(id, { maxBytes: uploadMaxBytes(), ...size(o.size) }, (stream) =>
        host.files.uploadStream(o.server as never, o.path as string, stream),
      );
    },
    "files.download": async (a) => {
      const o = args(a, ["server", "path", "transfer"]);
      const id = transfer(o.transfer);
      const file = await host.files.download(o.server as never, o.path as string);
      await transfers().send(id, atMost(file.stream, file.size), { maxBytes: TRANSFER_MAX_BYTES, size: file.size });
    },
    "files.downloadZip": async (a) => {
      const o = args(a, ["server", "path", "transfer"]);
      const id = transfer(o.transfer);
      const zip = await host.files.downloadZip(o.server as never, o.path as string);
      await transfers().send(id, zip.stream, { maxBytes: TRANSFER_MAX_BYTES });
    },

    "backups.create": async (a) => {
      const o = args(a, ["server", "filename", "components"]);
      return host.backups.create(o.server as never, { filename: o.filename as string, components: o.components as never });
    },
    "backups.restore": async (a) => {
      const o = args(a, ["server", "location"], ["components"]);
      await host.backups.restore(o.server as never, o.location as string, o.components as never);
    },
    "backups.remove": async (a) => {
      await host.backups.remove(args(a, ["location"]).location as string);
    },
    "backups.analyse": async (a) => host.backups.analyse(args(a, ["location"]).location as string),
    "backups.size": async (a) => host.backups.size(args(a, ["location"]).location as string),
    "backups.send": async (a) => {
      const o = args(a, ["location", "transfer"]);
      const id = transfer(o.transfer);
      const archive = await host.backups.open(o.location as string);
      // As long as it was when it was opened, and said so.
      await transfers().send(id, atMost(archive.stream, archive.size), {
        maxBytes: TRANSFER_MAX_BYTES,
        size: archive.size,
      });
    },
    "backups.receive": async (a) => {
      const o = args(a, ["location", "transfer"], ["size"]);
      const id = transfer(o.transfer);
      const sized = size(o.size);
      return receiving(id, { maxBytes: TRANSFER_MAX_BYTES, ...sized }, (stream) =>
        host.backups.receive(o.location as string, stream, sized),
      );
    },
    "backups.running": async (a) => {
      args(a, []);
      return ctx.jobs?.list() ?? { restores: [], creates: [] };
    },
    "backups.runJob": async (a) => {
      const o = args(a, ["job", "stream"]);
      const id = stream(o.stream);
      const job = o.job as BackupJob | null;
      // An imported archive is kept on the panel's machine: none is made here.
      if (!job || typeof job !== "object" || (job.type !== "backup:create" && job.type !== "backup:restore")) {
        refuse("A node makes and restores backups; it imports none");
      }
      // How far it is goes to the panel on a stream of its own. The job does
      // not hang on it: when the panel stops following (its connection ended),
      // the job goes on and its answer still comes.
      let feed: StreamFeed | null = null;
      await streams()
        .open(id, async (f) => {
          feed = f;
          return { stop: () => (feed = null) };
        })
        .catch(() => {});
      try {
        return await host.backups.runJob(job, { onProgress: (p) => feed?.progress(p) });
      } finally {
        (feed as StreamFeed | null)?.end("The job ended");
      }
    },

    "transfer.markServer": async (a) => {
      const o = args(a, ["moveId", "server"]);
      await host.transfer.markServer(o.moveId as string, o.server as never);
    },
    "transfer.unmarkServer": async (a) => {
      const o = args(a, ["moveId", "server"]);
      await host.transfer.unmarkServer(o.moveId as string, o.server as never);
    },
    "transfer.listServer": async (a) => host.transfer.listServer(args(a, ["server"]).server as never),
    "transfer.sendServer": async (a) => {
      const o = args(a, ["server", "transfer"]);
      const id = transfer(o.transfer);
      const send = transfers();
      const folder = await host.transfer.sendServer(o.server as never);
      // Its size is known only once all of it is sent.
      await send.send(id, folder.stream, { maxBytes: TRANSFER_MAX_BYTES });
    },
    "transfer.receiveServer": async (a) => {
      const o = args(a, ["moveId", "expect", "transfer"]);
      const id = transfer(o.transfer);
      // The guard lets no more through than a tar of what is expected can be.
      return receiving(id, { maxBytes: TRANSFER_MAX_BYTES }, (stream) =>
        host.transfer.receiveServer(o.moveId as string, stream, { expect: o.expect as never }),
      );
    },
    "transfer.listReceived": async (a) => host.transfer.listReceived(args(a, ["moveId"]).moveId as string),
    "transfer.placeReceived": async (a) => {
      const o = args(a, ["moveId", "server"]);
      return host.transfer.placeReceived(o.moveId as string, o.server as never);
    },
    "transfer.withdrawPlaced": async (a) => {
      const o = args(a, ["moveId", "server"]);
      await host.transfer.withdrawPlaced(o.moveId as string, o.server as never);
    },
    "transfer.discardReceived": async (a) => {
      await host.transfer.discardReceived(args(a, ["moveId"]).moveId as string);
    },
    "transfer.setAside": async (a) => {
      const o = args(a, ["moveId", "folder"]);
      await host.transfer.setAside(o.moveId as string, o.folder as string);
    },
    "transfer.restoreAside": async (a) => {
      const o = args(a, ["moveId", "folder"]);
      await host.transfer.restoreAside(o.moveId as string, o.folder as string);
    },
    "transfer.asideSize": async (a) => host.transfer.asideSize(args(a, ["moveId"]).moveId as string),
    "transfer.removeAside": async (a) => {
      await host.transfer.removeAside(args(a, ["moveId"]).moveId as string);
    },
    "transfer.checksumArchive": async (a) =>
      host.transfer.checksumArchive(args(a, ["location"]).location as string),

    "addons.list": async (a) => {
      const o = args(a, ["server", "kind"]);
      return (await host.addons.list(o.server as never, o.kind as never)).slice(0, ADDONS_MAX);
    },
    "addons.upload": async (a) => {
      const o = args(a, ["server", "kind", "filename", "transfer"], ["size"]);
      const id = transfer(o.transfer);
      // What it is to be, before anything of it arrives; and no more than the panel takes.
      checkAddonUpload(o.kind, o.filename);
      const bytes = await receiving(id, { maxBytes: ADDON_MAX_BYTES, ...size(o.size) }, (stream) =>
        whole(stream, ADDON_MAX_BYTES),
      );
      return host.addons.upload(o.server as never, o.kind as never, o.filename as string, bytes);
    },
    "addons.remove": async (a) => {
      const o = args(a, ["server", "kind", "filename"]);
      await host.addons.remove(o.server as never, o.kind as never, o.filename as string);
    },
    "addons.setEnabled": async (a) => {
      const o = args(a, ["server", "kind", "filename", "enabled"]);
      await host.addons.setEnabled(o.server as never, o.kind as never, o.filename as string, o.enabled as boolean);
    },
  };
}

const CODE = /^[A-Z][A-Z_]{0,63}$/;

/**
 * What the panel is told of a failure: a code it reads (the host's own, or
 * the one Docker's library gave) and a message without a path of the node.
 */
export function answerError(err: unknown): { code: string; message: string } {
  const message = withoutHostPaths(err instanceof Error ? err.message : String(err)).slice(0, 400);
  const code = errorCode(err);
  if (typeof code === "string" && CODE.test(code)) return { code, message };
  const status = (err as { statusCode?: unknown; cause?: { statusCode?: unknown } } | null) ?? {};
  if (status.statusCode === 404 || status.cause?.statusCode === 404) return { code: "CONTAINER_NOT_FOUND", message };
  if (isUserMessage(err)) return { code: "HOST_MESSAGE", message };
  return { code: "FAILED", message };
}

/** Errors the host throws with a text meant for the user ("Cannot read a directory"). */
const USER_MESSAGE_NAMES = new Set(["Error", "NotAPlainFileError"]);

/**
 * A message the host wrote for the user, as the panel shows one of its own
 * host's (lib/api/errors.ts): a plain error that carries nothing of the
 * system (no code, no errno, no system call, no status).
 */
function isUserMessage(err: unknown): boolean {
  if (!(err instanceof Error) || !err.message || !USER_MESSAGE_NAMES.has(err.name)) return false;
  const e = err as Error & Record<string, unknown>;
  return e.code === undefined && e.errno === undefined && e.syscall === undefined && e.statusCode === undefined;
}
