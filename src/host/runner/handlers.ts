import { HostError, errorCode } from "../errors";
import { LOG_TAIL_MAX_LINES } from "../limits";
import { withoutHostPaths } from "../paths";
import { ANSWER_MAX_BYTES, isStreamId, type OrderType } from "../protocol/messages";
import { AETHERA_LABEL } from "../protocol/results";
import type { ContainerMetrics, Host, LogEntry, LogLine, StreamHandle } from "../types";
import { RUNNER_VERSION } from "./version";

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
  end(reason: string): void;
}

export interface RunnerStreamsApi {
  /** Opens a stream under the panel's id. Rejects if it cannot be opened. */
  open(id: string, start: (feed: StreamFeed) => Promise<StreamHandle>): Promise<void>;
  stop(id: string): void;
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
}): Handlers {
  const { host } = ctx;
  const c = host.containers;
  const streams = () => ctx.streams ?? refuse("This runner does not follow anything");

  return {
    "node.version": async (a) => {
      args(a, []);
      return { version: RUNNER_VERSION };
    },
    "node.capacity": async (a) => {
      args(a, []);
      return host.system.capacity();
    },
    "node.uptime": async (a) => {
      args(a, []);
      return { uptimeSeconds: await host.system.uptimeSeconds() };
    },
    "node.autonomy": async (a) => {
      const o = args(a, ["list"]);
      if (!ctx.autonomy) refuse("This runner does not act alone");
      await ctx.autonomy.setList(o.list);
    },

    "containers.deploy": async (a) => {
      const o = args(a, ["server", "spec"]);
      return c.deploy(o.server as never, o.spec as never);
    },
    "containers.inspect": async (a) => {
      const found = await c.inspect(args(a, ["containerId"]).containerId as string);
      return found && { ...found, labels: ownLabels(found.labels) };
    },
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
  return { code: "FAILED", message };
}
