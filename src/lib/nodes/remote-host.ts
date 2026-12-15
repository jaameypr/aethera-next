import "server-only";

import { posix } from "node:path";
import { HostError, isHostError, type HostErrorCode, type HostErrorDetail } from "@/host/errors";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";
import {
  FIREWALL_PROTOCOL,
  orderTimeoutMs,
  PORT_UDP_PROTOCOL,
  RESTORE_PROGRESS_PROTOCOL,
  ROUTING_PROTOCOL,
  TRANSFER_MAX_BYTES,
  type OrderType,
} from "@/host/protocol/messages";
import { isHostReason } from "@/host/rules/host-reasons";
import { NO_DISK_ROOM, NODE_NO_DISK_ROOM, roomText } from "@/host/rules/room-figures";
import type {
  AddonFile,
  BackupArchive,
  BackupContents,
  BackupJob,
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
  Host,
  HostCapacity,
  LogEntry,
  PortCheck,
  RoutingState,
  RoutingWish,
  RunningServerContainer,
  ServerRef,
  StreamHandle,
  TextFileRead,
  TextFileWrite,
  TransferFor,
} from "@/host/types";
import { FIREWALL_NEEDS_UPDATE_TEXT, ROUTING_NEEDS_UPDATE_TEXT } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { onNodeEvent } from "./node-events";
import { OrderError, sendOrder } from "./outbox";
import { isOnline } from "./presence";
import { notServedMessage, runnerFactsOf } from "./runner-support";
import { closeStream, openStream, streamCount } from "./streams";
import { receiveForOrder, sendForOrder, type TransferPurpose } from "./transfer";

/**
 * A node as a host: the same interface as the local host, each call carried
 * to the node's runner as an order from the fixed list, its answer checked
 * (protocol/results.ts). The runner calls the same host function there.
 *
 * A node that is not there (offline, revoked, gone) fails every call at once
 * with HOST_UNREACHABLE: nothing waits for it, and nothing is decided about
 * its servers from it. What a node does not do (imports: an imported
 * archive is kept on the panel's machine) is refused with a message that
 * says so.
 *
 * Files that are uploaded or downloaded move as a transfer (transfer.ts):
 * the order names it, and the runner fetches or sends its pieces.
 */

export const NODE_UNREACHABLE_MESSAGE = "The node this server is on cannot be reached right now";
const NOT_YET = "This is not available for a server on a node yet";
/** How long the progress of a job is still taken after its answer came. */
const JOB_STREAM_GRACE_MS = 5_000;
export const ANOTHER_JOB = "The host answered another job than it was asked for";
const IMPORTS_HERE = "Imported archives are kept on the panel's machine, not on a node";
const READ_WHOLE = "An archive on a node is read as a whole, not in pieces";
/** A server's folder of archives: "<server id>/…". */
const SERVER_ARCHIVE = /^([0-9a-f]{24})\//;

/** Codes of the host's own errors: they come back as HostError. */
const HOST_CODES = new Set<HostErrorCode>([
  "HOST_UNREACHABLE",
  "OUTSIDE_SERVER_DIR",
  "INVALID_NAME",
  "INVALID_SERVER_REF",
  "NOT_FOUND",
  "CONTAINER_NOT_FOUND",
  "TOO_LARGE",
  "REFUSED",
  // The CloudNet codes: an order of the other role, and what a CloudNet node refuses.
  "WRONG_ROLE",
  "PATH_REFUSED",
  "RESERVED_PORT",
  "FIXED_PORT",
  "NOT_OPENED",
  "TOO_MANY_PORTS",
  "OPEN_OUTSIDE_PANEL",
  "FIREWALL_NOT_OURS",
  "HELPER_UNREACHABLE",
  "HELPER_BUSY",
  "CLOUDNET_UNREACHABLE",
  "REST_AUTH_FAILED",
  "UPDATE_REFUSED",
  "RANGE_TAKEN",
]);

/**
 * A text the file manager writes goes in its order up to this many characters
 * of JSON; a longer one (a large file, or one whose every character JSON
 * escapes) moves as a transfer.
 */
const INLINE_TEXT_MAX_CHARS = 4 * 1024 * 1024;

/** Orders that never reached a runner that answers: the node cannot be asked. */
const UNREACHABLE = new Set(["TIMEOUT", "NOT_ACTIVE", "DROPPED", "UNREACHABLE", "INVALID_NODE"]);

/** A failure the runner reported with a code of Docker's library (CONTAINER_ALREADY_RUNNING, …). */
export class NodeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "NodeError";
  }
}

/** The node cannot be given work: away, or its runner is one the panel does not serve (said so). */
function unreachable(nodeId?: string): HostError {
  return new HostError("HOST_UNREACHABLE", (nodeId && notServedMessage(nodeId)) || NODE_UNREACHABLE_MESSAGE);
}

function notYet(): never {
  throw new HostError("REFUSED", NOT_YET);
}

function refused(message: string): never {
  throw new HostError("REFUSED", message);
}

/** A job as the runner takes it: its own fields, and of the server only its reference. */
function jobArgs(job: BackupJob): Record<string, unknown> {
  const server = (s: ServerRef) => ({ id: s.id, projectKey: s.projectKey, identifier: s.identifier });
  if (job.type === "backup:create") {
    return { type: job.type, server: server(job.server), filename: job.filename, components: job.components };
  }
  if (job.type === "backup:restore") {
    return { type: job.type, server: server(job.server), location: job.location, components: job.components };
  }
  return refused(IMPORTS_HERE);
}

/** A node's name as it is now, or its id if it has none any more. */
async function nodeName(nodeId: string): Promise<string> {
  try {
    await connectDB();
    const node = await NodeModel.findById(nodeId).select("name").lean<{ name?: string }>();
    return node?.name || nodeId;
  } catch {
    return nodeId;
  }
}

/**
 * What a node's refusal names besides its code, as the panel keeps it: the
 * node's disk is named as the node's, and the figures of a full one go to
 * the panel's log (the node's own has them too), never to whoever asked. A
 * name no host gives is dropped: the refusal is then told by its code.
 */
function refusalDetail(nodeId: string, message: string, { reason, limit, room }: HostErrorDetail): HostErrorDetail {
  if (room) console.warn(`[nodes] Node ${nodeId} refused for want of room: ${message}: ${roomText(room)}`);
  return {
    ...(reason !== undefined && isHostReason(reason) ? { reason: reason === NO_DISK_ROOM ? NODE_NO_DISK_ROOM : reason } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

async function fromOrder(nodeId: string, err: unknown): Promise<Error> {
  if (!(err instanceof OrderError)) return err instanceof Error ? err : new Error(String(err));
  if (UNREACHABLE.has(err.code)) return unreachable(nodeId);
  if (err.code === "BUSY") return new HostError("HOST_UNREACHABLE", "The node has too many orders waiting");
  const message = err.detail ?? err.message;
  const detail = refusalDetail(nodeId, message, err.refusal);
  if (HOST_CODES.has(err.code as HostErrorCode)) return new HostError(err.code as HostErrorCode, message, detail);
  // A text the node's host wrote for the user: shown as the panel's own host's
  // would be, with the node's name in front, so it is told where it came from.
  if (err.code === "HOST_MESSAGE") {
    const told = new Error(`Node ${await nodeName(nodeId)}: ${message}`);
    // What it is, for a page that says it in its user's language (NOT_A_PLAIN_FILE).
    return detail.reason === undefined ? told : Object.assign(told, { reason: detail.reason });
  }
  return new NodeError(err.code, message);
}

/**
 * The name a download of `relative` gets, as the local host names it: the
 * last part of the path, or the server's for its whole folder.
 */
function downloadName(relative: string, server: ServerRef): string {
  const name = posix.basename(posix.normalize(relative.replace(/\\/g, "/")));
  // The whole folder is named after the server's folder, as on this machine.
  return name && name !== "." && name !== ".." && name !== "/" ? name : `${server.projectKey}-${server.identifier}`;
}

/**
 * What a transfer of an archive is: the panel's own work (a copy for a
 * restore), or a user's, counted for the server whose folder it is in.
 */
export function archivePurpose(
  location: string,
  by: TransferFor | undefined,
  direction: "upload" | "download",
): TransferPurpose {
  if (by?.panelWork) return { kind: "panel" };
  const serverId = SERVER_ARCHIVE.exec(location)?.[1];
  return {
    kind: direction === "upload" ? "user-upload" : "user-download",
    ...(serverId !== undefined ? { serverId } : {}),
    ...(by?.userId !== undefined ? { userId: by.userId } : {}),
  };
}

/**
 * What a transfer of a server's folder to a node is (a move): the panel's
 * own work, or a user's upload, counted for who started it.
 */
export function movePurpose(by: TransferFor | undefined): TransferPurpose {
  if (by?.panelWork) return { kind: "panel" };
  return { kind: "user-upload", ...(by?.userId !== undefined ? { userId: by.userId } : {}) };
}

/**
 * The servers a node has a backup job under way for, as its runner says:
 * a restore it goes on with although the panel could not wait for it.
 */
export async function runningBackupJobs(nodeId: string): Promise<{ restores: string[]; creates: string[] }> {
  if (!isOnline(nodeId)) throw unreachable(nodeId);
  try {
    return (await sendOrder(nodeId, "backups.running", {}, orderTimeoutMs("backups.running", {}))) as {
      restores: string[];
      creates: string[];
    };
  } catch (err) {
    throw await fromOrder(nodeId, err);
  }
}

/**
 * How far a restore into a server is that the node's runner still runs, as it
 * says now (`progress` null: it said nothing yet). Null when it runs none, and
 * when that is not known: the node is away or does not answer, or its runner
 * is from before the order. For a page that shows it, so never an error.
 */
export async function restoreProgressOf(
  nodeId: string,
  serverId: string,
): Promise<{ progress: BackupProgress | null } | null> {
  if (!isOnline(nodeId)) return null;
  if ((runnerFactsOf(nodeId)?.protocol ?? RESTORE_PROGRESS_PROTOCOL) < RESTORE_PROGRESS_PROTOCOL) return null;
  const args = { serverId };
  try {
    return (await sendOrder(nodeId, "backups.progress", args, orderTimeoutMs("backups.progress", args))) as {
      progress: BackupProgress | null;
    } | null;
  } catch {
    return null;
  }
}

export function createRemoteHost(nodeId: string): Host {
  async function call<T>(type: OrderType, args: Record<string, unknown> = {}): Promise<T> {
    if (!isOnline(nodeId)) throw unreachable(nodeId);
    try {
      return (await sendOrder(nodeId, type, args, orderTimeoutMs(type, args))) as T;
    } catch (err) {
      throw await fromOrder(nodeId, err);
    }
  }

  /**
   * Whether the node's runner takes the routing orders and the routing fields
   * of a spec (protocol 3). A runner that has not said its protocol in this
   * process is taken as it is: it is not online without a session.
   */
  const knowsRouting = () => (runnerFactsOf(nodeId)?.protocol ?? ROUTING_PROTOCOL) >= ROUTING_PROTOCOL;
  async function routingCall<T>(type: OrderType, args: Record<string, unknown> = {}): Promise<T> {
    if (!knowsRouting()) throw new HostError("REFUSED", ROUTING_NEEDS_UPDATE_TEXT);
    return call<T>(type, args);
  }

  /** Whether the node's runner takes firewall.status (protocol 4); a runner that has not said its protocol is taken as it is. */
  const knowsFirewall = () => (runnerFactsOf(nodeId)?.protocol ?? FIREWALL_PROTOCOL) >= FIREWALL_PROTOCOL;

  const ref = (server: ServerRef) => ({ id: server.id, projectKey: server.projectKey, identifier: server.identifier });

  /** What a transfer for `server` is, by whom it is for. */
  function purpose(server: ServerRef, by: TransferFor | undefined, direction: "upload" | "download"): TransferPurpose {
    if (by?.panelWork) return { kind: "panel" };
    return {
      kind: direction === "upload" ? "user-upload" : "user-download",
      serverId: server.id,
      ...(by?.userId !== undefined ? { userId: by.userId } : {}),
    };
  }

  /** An order that has the node fetch `source`; the source is let go of whatever happens. */
  async function sending<T>(
    type: OrderType,
    server: ServerRef,
    args: Record<string, unknown>,
    source: Uint8Array | ReadableStream<Uint8Array>,
    by: TransferFor | undefined,
  ): Promise<T> {
    if (!isOnline(nodeId)) {
      if (!(source instanceof Uint8Array)) await source.cancel().catch(() => {});
      throw unreachable(nodeId);
    }
    return sendForOrder(nodeId, source, purpose(server, by, "upload"), (transfer) =>
      call<T>(type, { ...args, server: ref(server), ...transfer }),
    );
  }

  /**
   * An order that has the node send something: what arrives, as a stream,
   * once its first piece did, with the size the node said.
   */
  async function receiving(
    type: OrderType,
    server: ServerRef,
    args: Record<string, unknown>,
    by: TransferFor | undefined,
  ): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null }> {
    if (!isOnline(nodeId)) throw unreachable(nodeId);
    return receiveForOrder(nodeId, purpose(server, by, "download"), { maxBytes: TRANSFER_MAX_BYTES }, (transfer) =>
      call<void>(type, { ...args, server: ref(server), ...transfer }),
    );
  }

  /** A stream the runner pushes, opened by `type` and stopped with stream.stop. */
  async function follow(
    type: "containers.followLogs" | "containers.followMetrics",
    args: Record<string, unknown>,
    sink: Parameters<typeof openStream>[1],
  ): Promise<StreamHandle> {
    if (!isOnline(nodeId)) throw unreachable(nodeId);
    const stream = openStream(nodeId, sink);
    try {
      await call(type, { stream, ...args });
    } catch (err) {
      closeStream(stream);
      throw err;
    }
    return {
      stop() {
        if (closeStream(stream)) void call("stream.stop", { stream }).catch(() => {});
      },
    };
  }

  return {
    id: nodeId,

    containers: {
      deploy: async (server, spec) => {
        // A runner of protocol 2 refuses these fields: it is never sent them.
        if ((spec.routing !== undefined || spec.proxyOff !== undefined) && !knowsRouting()) {
          throw new HostError("REFUSED", ROUTING_NEEDS_UPDATE_TEXT);
        }
        return call<DeployedContainer>("containers.deploy", {
          server: ref(server),
          spec: spec as Record<string, unknown>,
        });
      },
      inspect: (containerId) => call<ContainerInspection | null>("containers.inspect", { containerId }),
      givenEnv: (containerId) => call<string[] | null>("containers.givenEnv", { containerId }),
      start: (containerId) => call<void>("containers.start", { containerId }),
      stop: (containerId, timeoutSeconds) => call<void>("containers.stop", { containerId, timeoutSeconds }),
      remove: (containerId, how) => call<void>("containers.remove", { containerId, how }),
      list: (options) =>
        call<ContainerSummary[]>("containers.list", options?.all === undefined ? {} : { all: options.all }),
      listRunningServers: () => call<RunningServerContainer[]>("containers.listRunningServers"),
      pullImage: (image) => call<void>("containers.pullImage", { image }),
      sendLine: (containerId, line) => call<void>("containers.sendLine", { containerId, line }),
      tailLogs: (containerId, lines) => call<LogEntry[]>("containers.tailLogs", { containerId, lines }),
      followLogs: (containerId, options, sink) =>
        follow("containers.followLogs", { containerId, tail: options.tail }, {
          line: (line) => sink.onLine(line),
          end: (reason) => sink.onEnd(reason),
        }),
      metrics: (containerId) => call<ContainerMetrics>("containers.metrics", { containerId }),
      followMetrics: (containerId, sink) =>
        follow("containers.followMetrics", { containerId }, {
          sample: (metrics) => sink.onMetrics(metrics),
          end: () => sink.onEnd(),
        }),
      // What the runner reports (POST events): the panel's listener takes
      // them for every node; this is the same, for one node.
      watchEvents: async (sink) => {
        const stop = onNodeEvent((from, event) => {
          if (from === nodeId) sink.onEvent(event);
        });
        return { stop };
      },
    },

    ports: {
      check: async (port, options) => {
        const args: Record<string, unknown> = { port };
        if (options?.ignoreContainerId !== undefined) args.ignoreContainerId = options.ignoreContainerId;
        if (options?.quick !== undefined) args.quick = options.quick;
        if ((options?.protocol ?? "tcp") === "tcp") return call<PortCheck>("ports.check", args);

        // A runner that asks over TCP only refuses the field: what it would
        // say of the port over TCP says nothing about the one over UDP.
        const unknown: PortCheck = { status: "unknown", reason: "The runner on this node checks ports over TCP only" };
        if ((runnerFactsOf(nodeId)?.protocol ?? PORT_UDP_PROTOCOL) < PORT_UDP_PROTOCOL) return unknown;
        try {
          return await call<PortCheck>("ports.check", { ...args, protocol: options!.protocol });
        } catch (err) {
          if (isHostError(err) && err.code === "REFUSED" && err.message === 'This order does not take "protocol"') return unknown;
          throw err;
        }
      },
    },

    serverDir: {
      ensure: (server) => call<{ movedAside: string | null }>("serverDir.ensure", { server: ref(server) }),
      size: (server) => call<number>("serverDir.size", { server: ref(server) }),
      remove: (server) => call<void>("serverDir.remove", { server: ref(server) }),
      locate: async () => notYet(),
    },

    files: {
      tree: (server) => call<FileNode[]>("files.tree", { server: ref(server) }),
      read: (server, path) => call<{ content: string; size: number }>("files.read", { server: ref(server), path }),
      write: async (server, path, content) => {
        // Checked before anything is sent, as the local host does.
        if (typeof content !== "string") throw new TypeError("File content must be text");
        if (JSON.stringify(content).length <= INLINE_TEXT_MAX_CHARS) {
          return call<void>("files.write", { server: ref(server), path, content });
        }
        const bytes = new TextEncoder().encode(content);
        if (bytes.byteLength > TEXT_FILE_MAX_BYTES) throw new RangeError("File content is larger than a text file may be");
        await sending<void>("files.upload", server, { path }, bytes, undefined);
      },
      remove: (server, path) => call<void>("files.remove", { server: ref(server), path }),
      upload: (server, path, data, by) => sending<void>("files.upload", server, { path }, data, by),
      uploadStream: (server, path, data, by) => sending<void>("files.upload", server, { path }, data, by),
      move: (server, from, to) => call<void>("files.move", { server: ref(server), from, to }),
      download: async (server, path, by) => {
        const { stream, size } = await receiving("files.download", server, { path }, by);
        if (size === null) {
          await stream.cancel().catch(() => {});
          throw new NodeError("FAILED", "The node did not say how large the file is");
        }
        return { stream, filename: downloadName(path, server), size };
      },
      downloadZip: async (server, path, by) => {
        const { stream } = await receiving("files.downloadZip", server, { path }, by);
        return { stream, filename: `${downloadName(path, server)}.zip` };
      },
    },

    textFiles: {
      read: (server, path, options) =>
        call<TextFileRead>("textFiles.read", {
          server: ref(server),
          path,
          ...(options !== undefined ? { options } : {}),
        }),
      write: (server, path, text, options) =>
        call<TextFileWrite>("textFiles.write", {
          server: ref(server),
          path,
          text,
          ...(options !== undefined ? { options } : {}),
        }),
      create: (server, name, text, owner) =>
        call<void>("textFiles.create", {
          server: ref(server),
          name,
          text,
          ...(owner !== undefined ? { owner } : {}),
        }),
      find: (server, query) =>
        call<{ files: FoundTextFile[]; counted: number }>("textFiles.find", {
          server: ref(server),
          query: query as unknown as Record<string, unknown>,
        }),
    },

    addons: {
      list: (server, kind) => call<AddonFile[]>("addons.list", { server: ref(server), kind }),
      upload: (server, kind, filename, data, by) =>
        sending<AddonFile>("addons.upload", server, { kind, filename }, data, by),
      // The same order: the node fetches the add-on as it fetches the bytes,
      // a piece at a time, and writes each as it arrives (ADDON_STREAM_PROTOCOL).
      uploadStream: (server, kind, filename, data, by) =>
        sending<AddonFile>("addons.upload", server, { kind, filename }, data, by),
      remove: (server, kind, filename) => call<void>("addons.remove", { server: ref(server), kind, filename }),
      setEnabled: (server, kind, filename, enabled) =>
        call<void>("addons.setEnabled", { server: ref(server), kind, filename, enabled }),
    },

    backups: {
      create: (server, options) =>
        call<BackupArchive>("backups.create", {
          server: ref(server),
          filename: options.filename,
          components: options.components,
        }),
      restore: (server, location, components) =>
        call<void>("backups.restore", {
          server: ref(server),
          location,
          ...(components !== undefined ? { components } : {}),
        }),
      remove: (location) => call<void>("backups.remove", { location }),
      analyse: (location) => call<BackupContents>("backups.analyse", { location }),
      size: (location) => call<number | null>("backups.size", { location }),
      read: async () => refused(READ_WHOLE),
      open: async (location, by) => {
        if (!isOnline(nodeId)) throw unreachable(nodeId);
        const { stream, size } = await receiveForOrder(
          nodeId,
          archivePurpose(location, by, "download"),
          { maxBytes: TRANSFER_MAX_BYTES },
          (transfer) => call<void>("backups.send", { location, ...transfer }),
        );
        if (size === null) {
          await stream.cancel().catch(() => {});
          throw new NodeError("FAILED", "The node did not say how large the archive is");
        }
        return { stream, size };
      },
      receive: async (location, stream, options) => {
        if (!isOnline(nodeId)) {
          await stream.cancel().catch(() => {});
          throw unreachable(nodeId);
        }
        return sendForOrder(nodeId, stream, archivePurpose(location, options?.by, "upload"), (transfer) =>
          call<BackupArchive>("backups.receive", {
            location,
            ...transfer,
            ...(options?.size !== undefined ? { size: options.size } : {}),
          }),
        );
      },
      importArchive: async () => refused(IMPORTS_HERE),
      stageStream: async (stream) => {
        await stream.cancel().catch(() => {});
        return refused(IMPORTS_HERE);
      },
      stagedDownloads: async () => [],
      removeStaged: async () => refused(IMPORTS_HERE),
      // The runner clears its own backup folder (runner/sweep.ts).
      sweepStaged: async () => 0,
      runJob: async (job, sink) => {
        const args = jobArgs(job);
        if (!isOnline(nodeId)) throw unreachable(nodeId);
        // How far it is comes on a stream of its own; the answer is the result.
        // What the runner pushed last may come just after its answer: the
        // stream is let go of when the runner ends it, or a little later.
        let ended = () => {};
        const over = new Promise<void>((resolve) => (ended = resolve));
        const stream = openStream(nodeId, {
          progress: (p) => sink?.onProgress(p),
          end: () => ended(),
        });
        try {
          const result = await call<BackupJobResult>("backups.runJob", { job: args, stream });
          // The answer must be of the job that was sent: a restore answered
          // as a backup made would name an archive nobody asked for.
          if (result.type !== job.type) throw new NodeError("FAILED", ANOTHER_JOB);
          return result;
        } finally {
          const late = setTimeout(() => closeStream(stream), JOB_STREAM_GRACE_MS);
          late.unref?.();
          void over.then(() => clearTimeout(late));
        }
      },
    },

    transfer: {
      markServer: (moveId, server) => call<void>("transfer.markServer", { moveId, server: ref(server) }),
      unmarkServer: (moveId, server) => call<void>("transfer.unmarkServer", { moveId, server: ref(server) }),
      listServer: (server) => call<FolderListing>("transfer.listServer", { server: ref(server) }),
      // The node sends the folder as it reads it: its size is not known before.
      sendServer: (server, by) => receiving("transfer.sendServer", server, {}, by),
      receiveServer: async (moveId, stream, options) => {
        if (!isOnline(nodeId)) {
          await stream.cancel().catch(() => {});
          throw unreachable(nodeId);
        }
        const expect = { entries: options.expect.entries, bytes: options.expect.bytes };
        // Only the transfer's id: the runner takes no size for a folder.
        return sendForOrder(nodeId, stream, movePurpose(options.by), (t) =>
          call<{ entries: number; bytes: number }>("transfer.receiveServer", { moveId, expect, transfer: t.transfer }),
        );
      },
      listReceived: (moveId) => call<FolderListing>("transfer.listReceived", { moveId }),
      placeReceived: (moveId, server) =>
        call<{ movedAside: string | null }>("transfer.placeReceived", { moveId, server: ref(server) }),
      withdrawPlaced: (moveId, server) => call<void>("transfer.withdrawPlaced", { moveId, server: ref(server) }),
      discardReceived: (moveId) => call<void>("transfer.discardReceived", { moveId }),
      setAside: (moveId, folder) => call<void>("transfer.setAside", { moveId, folder }),
      restoreAside: (moveId, folder) => call<void>("transfer.restoreAside", { moveId, folder }),
      asideSize: (moveId) => call<number | null>("transfer.asideSize", { moveId }),
      removeAside: (moveId) => call<void>("transfer.removeAside", { moveId }),
      checksumArchive: (location) => call<{ size: number; sha256: string }>("transfer.checksumArchive", { location }),
    },

    routing: {
      apply: (wish: RoutingWish) =>
        routingCall<RoutingState>("routing.apply", {
          wish: { domain: wish.domain, routes: wish.routes.map((r) => ({ name: r.name, server: ref(r.server) })) },
        }),
      status: () => routingCall<RoutingState>("routing.status"),
      restartRouter: () => routingCall<RoutingState>("routing.restartRouter"),
    },

    firewall: {
      status: async () => {
        if (!knowsFirewall()) throw new HostError("REFUSED", FIREWALL_NEEDS_UPDATE_TEXT);
        return call<FirewallState>("firewall.status");
      },
    },

    system: {
      ping: async () => {
        if (!isOnline(nodeId)) throw unreachable(nodeId);
      },
      uptimeSeconds: async () => (await call<{ uptimeSeconds: number }>("node.uptime")).uptimeSeconds,
      health: async () => {
        if (!isOnline(nodeId)) throw unreachable(nodeId);
        return { daemon: "connected", circuit: "closed", activeStreams: streamCount(nodeId), pendingOperations: 0 };
      },
      memory: async () => (await call<HostCapacity>("node.capacity")).memory,
      diskUsage: async () => notYet(),
      capacity: () => call<HostCapacity>("node.capacity"),
    },
  };
}
