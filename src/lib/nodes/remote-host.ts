import "server-only";

import { posix } from "node:path";
import { HostError, type HostErrorCode } from "@/host/errors";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";
import { orderTimeoutMs, TRANSFER_MAX_BYTES, type OrderType } from "@/host/protocol/messages";
import type {
  AddonFile,
  ContainerInspection,
  ContainerMetrics,
  ContainerSummary,
  DeployedContainer,
  FileNode,
  FoundTextFile,
  Host,
  HostCapacity,
  LogEntry,
  PortCheck,
  RunningServerContainer,
  ServerRef,
  StreamHandle,
  TextFileRead,
  TextFileWrite,
  TransferFor,
} from "@/host/types";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { onNodeEvent } from "./node-events";
import { OrderError, sendOrder } from "./outbox";
import { isOnline } from "./presence";
import { closeStream, openStream, streamCount } from "./streams";
import { receiveForOrder, sendForOrder, type TransferPurpose } from "./transfer";

/**
 * A node as a host: the same interface as the local host, each call carried
 * to the node's runner as an order from the fixed list, its answer checked
 * (protocol/results.ts). The runner calls the same host function there.
 *
 * A node that is not there (offline, revoked, gone) fails every call at once
 * with HOST_UNREACHABLE: nothing waits for it, and nothing is decided about
 * its servers from it. What a node does not do yet (backups: a later
 * stage) is refused with a message that says so.
 *
 * Files that are uploaded or downloaded move as a transfer (transfer.ts):
 * the order names it, and the runner fetches or sends its pieces.
 */

export const NODE_UNREACHABLE_MESSAGE = "The node this server is on cannot be reached right now";
const NOT_YET = "This is not available for a server on a node yet";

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

function unreachable(): HostError {
  return new HostError("HOST_UNREACHABLE", NODE_UNREACHABLE_MESSAGE);
}

function notYet(): never {
  throw new HostError("REFUSED", NOT_YET);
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

async function fromOrder(nodeId: string, err: unknown): Promise<Error> {
  if (!(err instanceof OrderError)) return err instanceof Error ? err : new Error(String(err));
  if (UNREACHABLE.has(err.code)) return unreachable();
  if (err.code === "BUSY") return new HostError("HOST_UNREACHABLE", "The node has too many orders waiting");
  const message = err.detail ?? err.message;
  if (HOST_CODES.has(err.code as HostErrorCode)) return new HostError(err.code as HostErrorCode, message);
  // A text the node's host wrote for the user: shown as the panel's own host's
  // would be, with the node's name in front, so it is told where it came from.
  if (err.code === "HOST_MESSAGE") return new Error(`Node ${await nodeName(nodeId)}: ${message}`);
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

export function createRemoteHost(nodeId: string): Host {
  async function call<T>(type: OrderType, args: Record<string, unknown> = {}): Promise<T> {
    if (!isOnline(nodeId)) throw unreachable();
    try {
      return (await sendOrder(nodeId, type, args, orderTimeoutMs(type, args))) as T;
    } catch (err) {
      throw await fromOrder(nodeId, err);
    }
  }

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
      throw unreachable();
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
    if (!isOnline(nodeId)) throw unreachable();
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
    if (!isOnline(nodeId)) throw unreachable();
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
      deploy: (server, spec) =>
        call<DeployedContainer>("containers.deploy", { server: ref(server), spec: spec as Record<string, unknown> }),
      inspect: (containerId) => call<ContainerInspection | null>("containers.inspect", { containerId }),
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
      check: (port, options) => {
        const args: Record<string, unknown> = { port };
        if (options?.ignoreContainerId !== undefined) args.ignoreContainerId = options.ignoreContainerId;
        if (options?.quick !== undefined) args.quick = options.quick;
        return call<PortCheck>("ports.check", args);
      },
    },

    serverDir: {
      ensure: (server) => call<void>("serverDir.ensure", { server: ref(server) }),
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
      remove: (server, kind, filename) => call<void>("addons.remove", { server: ref(server), kind, filename }),
      setEnabled: (server, kind, filename, enabled) =>
        call<void>("addons.setEnabled", { server: ref(server), kind, filename, enabled }),
    },

    backups: {
      create: async () => notYet(),
      restore: async () => notYet(),
      remove: async () => notYet(),
      analyse: async () => notYet(),
      size: async () => notYet(),
      read: async () => notYet(),
      importArchive: async () => notYet(),
      stageChunk: async () => notYet(),
      stagedUpload: async () => notYet(),
      stageStream: async () => notYet(),
      sweepStaged: async () => notYet(),
      runJob: async () => notYet(),
    },

    system: {
      ping: async () => {
        if (!isOnline(nodeId)) throw unreachable();
      },
      uptimeSeconds: async () => (await call<{ uptimeSeconds: number }>("node.uptime")).uptimeSeconds,
      health: async () => {
        if (!isOnline(nodeId)) throw unreachable();
        return { daemon: "connected", circuit: "closed", activeStreams: streamCount(nodeId), pendingOperations: 0 };
      },
      memory: async () => (await call<HostCapacity>("node.capacity")).memory,
      diskUsage: async () => notYet(),
      capacity: () => call<HostCapacity>("node.capacity"),
    },
  };
}
