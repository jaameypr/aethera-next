import "server-only";

import { HostError, type HostErrorCode } from "@/host/errors";
import { orderTimeoutMs, type OrderType } from "@/host/protocol/messages";
import type {
  ContainerInspection,
  ContainerMetrics,
  ContainerSummary,
  DeployedContainer,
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
} from "@/host/types";
import { onNodeEvent } from "./node-events";
import { OrderError, sendOrder } from "./outbox";
import { isOnline } from "./presence";
import { closeStream, openStream, streamCount } from "./streams";

/**
 * A node as a host: the same interface as the local host, each call carried
 * to the node's runner as an order from the fixed list, its answer checked
 * (protocol/results.ts). The runner calls the same host function there.
 *
 * A node that is not there (offline, revoked, gone) fails every call at once
 * with HOST_UNREACHABLE: nothing waits for it, and nothing is decided about
 * its servers from it. What a node does not do yet (the file manager,
 * add-ons, backups: later stages) is refused with a message that says so.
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

function fromOrder(err: unknown): Error {
  if (!(err instanceof OrderError)) return err instanceof Error ? err : new Error(String(err));
  if (UNREACHABLE.has(err.code)) return unreachable();
  if (err.code === "BUSY") return new HostError("HOST_UNREACHABLE", "The node has too many orders waiting");
  const message = err.detail ?? err.message;
  if (HOST_CODES.has(err.code as HostErrorCode)) return new HostError(err.code as HostErrorCode, message);
  return new NodeError(err.code, message);
}

export function createRemoteHost(nodeId: string): Host {
  async function call<T>(type: OrderType, args: Record<string, unknown> = {}): Promise<T> {
    if (!isOnline(nodeId)) throw unreachable();
    try {
      return (await sendOrder(nodeId, type, args, orderTimeoutMs(type, args))) as T;
    } catch (err) {
      throw fromOrder(err);
    }
  }

  const ref = (server: ServerRef) => ({ id: server.id, projectKey: server.projectKey, identifier: server.identifier });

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
      remove: async () => notYet(),
      locate: async () => notYet(),
    },

    files: {
      tree: async () => notYet(),
      read: async () => notYet(),
      write: async () => notYet(),
      remove: async () => notYet(),
      upload: async () => notYet(),
      uploadStream: async () => notYet(),
      move: async () => notYet(),
      download: async () => notYet(),
      downloadZip: async () => notYet(),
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
      list: async () => notYet(),
      upload: async () => notYet(),
      remove: async () => notYet(),
      setEnabled: async () => notYet(),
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
