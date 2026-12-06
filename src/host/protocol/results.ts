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
import { LOG_LINE_MAX_CHARS, LOG_TAIL_MAX_LINES, TEXT_FILE_MAX_BYTES } from "../limits";
import type {
  ContainerInspection,
  ContainerMetrics,
  ContainerSummary,
  DeployedContainer,
  FoundTextFile,
  LogEntry,
  LogLine,
  PortCheck,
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
