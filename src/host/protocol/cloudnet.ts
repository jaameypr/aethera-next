import { HostError } from "../errors";
import { amount, fail, finite, list, object, whole } from "./check";

/**
 * What the panel may ask of a CloudNet runner, and what it answers (the
 * CloudNet orders of messages.ts). Checked by the runner before it acts and
 * by the panel when it reads an answer: exact fields, types and ranges.
 *
 * The REST relay hands the panel CloudNet's own REST API on the node, with
 * the runner's REST user (global admin): a method and a path the relay
 * allows (RELAY_ALLOWED), a query and a JSON body, never a header. What it
 * grants is CloudNet admin, and CloudNet admin is code execution as the
 * user `cloudnet` (its node config names the java every service starts, a
 * module is a jar it loads). So the path list is no boundary against a
 * panel that is taken over; the boundaries are elsewhere:
 *   - the relay reaches http://127.0.0.1:<restPort> only (rest.ts), and
 *     CloudNet's REST and node ports are never opened;
 *   - CloudNet runs as its own user, `cloudnet`, which is neither root nor
 *     the runner's;
 *   - ufw changes only through the root helper and its port rules.
 * The list keeps the relay to what the panel's pages use, so that a new
 * endpoint of a later module-rest is refused until it is reviewed.
 *
 * Pure: it is bundled into the panel and into the CloudNet runner.
 */

export const RELAY_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type RelayMethod = (typeof RELAY_METHODS)[number];
/** A relayed body as JSON, and a relayed answer's body: less than this many bytes, and at most this many. */
export const RELAY_BODY_MAX = 1_048_576;
export const RELAY_PATH_MAX = 2048;
/** Entries of a relayed call's query. */
export const RELAY_QUERY_MAX = 32;

/** CloudNet's node listener and its REST API: on 127.0.0.1 only, and never opened. */
export const CLOUDNET_NODE_PORT = 1410;
export const CLOUDNET_REST_PORT = 2812;
/** Kept free for the network between CloudNet nodes (clusters). */
export const WIREGUARD_PORT = 51820;
/** The proxy's port when the install names none: open from the install on, and fixed. */
export const PROXY_PORT_DEFAULT = 25565;
/** Ports the panel may have opened on a CloudNet node at once. */
export const OPEN_PORTS_MAX = 64;
/** Every port below this is refused. */
export const PORT_MIN = 1024;

const QUERY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const QUERY_VALUE_MAX = 1024;
const CONTENT_TYPE_MAX = 256;
/** CloudNet's version as the installer pinned it. */
const CLOUDNET_VERSION_MAX = 64;
/** The SSH ports and the proxy a list names as fixed. */
const FIXED_PORTS_MAX = 17;

/** Every character but control, format, private-use and unassigned ones (and no line break). */
function isPrintable(value: string): boolean {
  return !/\p{C}/u.test(value);
}

/** The CloudNet version a runner says it runs: printable, 1 to 64 characters. */
export function isCloudnetVersion(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= CLOUDNET_VERSION_MAX && isPrintable(value);
}

// ---------------------------------------------------------------------------
// The REST relay
// ---------------------------------------------------------------------------

export interface RestCall {
  method: RelayMethod;
  /** Under /api/v3/: a pair of RELAY_ALLOWED with the method (relayCallProblem). */
  path: string;
  query: Record<string, string>;
  /** Sent as JSON; none for a GET. */
  body?: unknown;
}

const RELAY_PATH = /^\/api\/v3(\/[A-Za-z0-9_~-][A-Za-z0-9_.~-]*)+$/;

/**
 * The calls the relay makes, as (method, path) pairs: every other one is
 * refused (PATH_REFUSED) before anything is sent. Checked against the
 * routes of module-rest 0.5.1 (V3HttpHandlerNode). #57 adds its pairs one
 * by one, each reviewed.
 *
 *   GET /api/v3/node         the node's info (Task 13's check that the relay works)
 *   GET /api/v3/node/ping    a ping, with no body worth reading
 *
 * Never allowed, whatever a later feature wants (module-rest 0.5.1):
 *   - auth*, user*, module/cloudnet-rest*: CloudNet's tokens and REST users;
 *   - database*: the node's databases hold the REST users
 *     (cloudnet_rest_users), their hashes, and let them be written or
 *     cleared;
 *   - module/* writes (load, unload, uninstall, config) and module/reload:
 *     a module is a jar the node runs;
 *   - PUT node/config: the java every service starts, the listeners, the
 *     IP whitelist;
 *   - cluster POST, PUT and DELETE: the node would connect out to another
 *     host;
 *   - serviceVersion/load and serviceVersion/install: the node fetches any
 *     URL (SSRF from the node).
 * When #57 admits the console (POST /api/v3/cluster/<node>/command), the
 * runner refuses a command whose first word is `rest`, in any case: the
 * REST module's console command creates and deletes REST users and their
 * scopes, and the install's user stays the only one.
 */
export type RelayPairs = ReadonlyArray<readonly [RelayMethod, RegExp]>;

export const RELAY_ALLOWED: RelayPairs = [
  ["GET", /^\/api\/v3\/node$/],
  ["GET", /^\/api\/v3\/node\/ping$/],
];

/** For tests only: other pairs than RELAY_ALLOWED, to reach the rules for a body. */
export interface RelayCheckOptions {
  allowed?: RelayPairs;
}

/**
 * Why the relay does not take `path` with any method, or null if some
 * allowed pair names it. First the path's form: under /api/v3/, plain
 * segments (no `%`, no dot segment, no query or fragment, no backslash), at
 * most RELAY_PATH_MAX characters. Then RELAY_ALLOWED.
 */
export function relayPathProblem(path: string, o: RelayCheckOptions = {}): string | null {
  const allowed = o.allowed ?? RELAY_ALLOWED;
  if (typeof path !== "string") return "The path is not a text";
  if (path.length > RELAY_PATH_MAX) return `The path is longer than ${RELAY_PATH_MAX} characters`;
  if (!RELAY_PATH.test(path)) return "The path is not one under /api/v3/ of plain segments";
  const segments = path.split("/").slice(3);
  if (segments.some((segment) => segment === "." || segment === "..")) return "The path holds a dot segment";
  if (!allowed.some(([, pattern]) => pattern.test(path))) return "The relay does not take this path";
  return null;
}

/** Why the relay does not make the call `method` `path`, or null if RELAY_ALLOWED names the pair. */
export function relayCallProblem(method: string, path: string, o: RelayCheckOptions = {}): string | null {
  const problem = relayPathProblem(path, o);
  if (problem) return problem;
  if (!(o.allowed ?? RELAY_ALLOWED).some(([one, pattern]) => one === method && pattern.test(path))) {
    return `The relay does not take ${String(method).slice(0, 16)} for this path`;
  }
  return null;
}

function query(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("Not a query");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > RELAY_QUERY_MAX) fail(`A query of more than ${RELAY_QUERY_MAX} entries`);
  for (const [name, v] of entries) {
    if (!QUERY_NAME.test(name)) fail("Not a name in the query");
    if (typeof v !== "string" || v.length > QUERY_VALUE_MAX || !isPrintable(v)) fail("Not a value in the query");
  }
  // Own properties whatever their names (fromEntries defines, it does not assign).
  return Object.fromEntries(entries) as Record<string, string>;
}

/** The bytes of `body` as the relay sends it (JSON). */
export function relayBodyBytes(body: unknown): number {
  const json = JSON.stringify(body);
  if (typeof json !== "string") fail("Not a body that can be sent as JSON");
  return Buffer.byteLength(json);
}

/**
 * A call for the relay. Throws a ProtocolError for one that is malformed, a
 * HostError PATH_REFUSED for a path the relay does not take, and a HostError
 * TOO_LARGE for a body of RELAY_BODY_MAX bytes or more.
 */
export function parseRestCall(v: unknown, o: RelayCheckOptions = {}): RestCall {
  const c = object(v, ["method", "path", "query"], ["body"]);
  if (typeof c.method !== "string" || !(RELAY_METHODS as readonly string[]).includes(c.method)) {
    fail("Not a method the relay takes");
  }
  if (typeof c.path !== "string") fail("Not a path");
  const problem = relayCallProblem(c.method, c.path, o);
  if (problem) throw new HostError("PATH_REFUSED", problem);
  const call: RestCall = { method: c.method as RelayMethod, path: c.path, query: query(c.query) };
  if (c.body !== undefined) {
    if (call.method === "GET") fail("A GET carries no body");
    if (relayBodyBytes(c.body) >= RELAY_BODY_MAX) {
      throw new HostError("TOO_LARGE", `The body is larger than the relay takes (${RELAY_BODY_MAX} bytes)`);
    }
    call.body = c.body;
  }
  return call;
}

/** What CloudNet answered, as it answered it: its status (a redirect too, never followed), its type and its body. */
export interface RestAnswer {
  status: number;
  contentType: string | null;
  body: string;
}

export function parseRestAnswer(value: unknown): RestAnswer {
  const o = object(value, ["status", "contentType", "body"]);
  const status = whole(o.status, 100, 599, "an HTTP status");
  let contentType: string | null = null;
  if (o.contentType !== null) {
    if (typeof o.contentType !== "string" || o.contentType.length > CONTENT_TYPE_MAX || !isPrintable(o.contentType)) {
      fail("Not a content type");
    }
    contentType = o.contentType;
  }
  if (typeof o.body !== "string" || o.body.length > RELAY_BODY_MAX) fail("Not a body the relay answers");
  return { status, contentType, body: o.body };
}

// ---------------------------------------------------------------------------
// The host, CloudNet's restart, the ports
// ---------------------------------------------------------------------------

export interface HostMetrics {
  cores: number;
  /** The load averages of 1, 5 and 15 minutes. */
  load: [number, number, number];
  memory: { total: number; available: number };
  /** The file system CloudNet's folder is on. */
  disk: { total: number; free: number };
  uptimeSeconds: number;
}

export function parseHostMetrics(value: unknown): HostMetrics {
  const o = object(value, ["cores", "load", "memory", "disk", "uptimeSeconds"]);
  const cores = whole(o.cores, 1, 4096, "a number of cores");
  const loads = list(o.load, 3, "load averages");
  if (loads.length !== 3) fail("Not three load averages");
  const load = loads.map((one) => finite(one, 0, 1e6, "a load average")) as [number, number, number];
  const m = object(o.memory, ["total", "available"]);
  const memory = { total: amount(m.total, "a memory size"), available: amount(m.available, "a memory size") };
  if (memory.available > memory.total) fail("More memory available than there is");
  const d = object(o.disk, ["total", "free"]);
  const disk = { total: amount(d.total, "a disk size"), free: amount(d.free, "a disk size") };
  if (disk.free > disk.total) fail("More free than there is");
  return { cores, load, memory, disk, uptimeSeconds: amount(o.uptimeSeconds, "an uptime") };
}

/** What `cloudnet.restart` answers: the helper restarts CloudNet; it is not waited for. */
export function parseRestartAnswer(value: unknown): { state: "restarting" } {
  const o = object(value, ["state"]);
  if (o.state !== "restarting") fail("Not a restart state");
  return { state: "restarting" };
}

/** What `cloudnet.update` answers: the new runner is in place, and the helper restarts it (its end: `node.version`). */
export function parseUpdatingAnswer(value: unknown): { state: "updating" } {
  const o = object(value, ["state"]);
  if (o.state !== "updating") fail("Not an update state");
  return { state: "updating" };
}

export interface PortSpec {
  port: number;
  proto: "tcp" | "udp";
}

export function parsePortSpec(value: unknown): PortSpec {
  const o = object(value, ["port", "proto"]);
  const port = whole(o.port, 1, 65535, "a port");
  if (o.proto !== "tcp" && o.proto !== "udp") fail("Not tcp or udp");
  return { port, proto: o.proto };
}

/** The ports open on a CloudNet node: those the panel opened, and those that stay open (SSH's and the proxy's). */
export interface PortList {
  opened: PortSpec[];
  fixed: (PortSpec & { reason: "ssh" | "proxy" })[];
}

export function parsePortList(value: unknown): PortList {
  const o = object(value, ["opened", "fixed"]);
  const opened = list(o.opened, OPEN_PORTS_MAX, "opened ports").map(parsePortSpec);
  const fixed = list(o.fixed, FIXED_PORTS_MAX, "fixed ports").map((one): PortList["fixed"][number] => {
    const f = object(one, ["port", "proto", "reason"]);
    const reason = f.reason;
    if (reason !== "ssh" && reason !== "proxy") fail("Not why a port is fixed");
    return { ...parsePortSpec({ port: f.port, proto: f.proto }), reason };
  });
  return { opened, fixed };
}
