import { HostError } from "./errors";
import { ADDON_MAX_BYTES, TEXT_FILE_MAX_BYTES, uploadMaxBytes } from "./limits";
import { sizeText } from "./rules/sizes";
import {
  assertFolderName,
  assertMoveId,
  assertServerRef,
  isPlainName,
  isRestoreCopyLocation,
} from "./paths";
import { cappedToTar, receiveExpect } from "./move-limits";
import { isRoutableServer, normaliseDomain, ROUTE_NAME, ROUTES_MAX } from "./rules/routing";
import { IMAGE_MAX_LENGTH, isAllowedImage, isImageReference } from "./rules/images";
import type {
  AddonKind,
  BackupComponent,
  BackupJob,
  ContainerRemoval,
  ContainerSpec,
  Host,
  HostTransfer,
  RoutingWish,
  ServerRef,
  TextFileQuery,
} from "./types";

/**
 * A host that checks every argument before it acts.
 *
 * The panel's own local host trusts its caller: the caller is the panel. A
 * runner takes its orders over the network, and the panel that sends them is
 * all it trusts; even so, what reaches the node's Docker and disk is checked
 * here, on the node, again:
 *
 *   - a container call only acts on a container that carries the labels of
 *     an Aethera server (a server's container on this host);
 *   - a container is made only from the panel's preset, with the fields a
 *     spec may have, each within its range;
 *   - a backup location is an archive of a server or an imported archive, a
 *     staged name an upload or a download in the import folder;
 *   - every length and count is capped, so nothing is allocated because it
 *     was asked for.
 *
 * Anything else is refused (HostError REFUSED) before the host is asked.
 */

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** The most one read of an archive hands out (a piece of a transfer). */
export const READ_MAX_BYTES = 8 * 1024 * 1024;
/** The most one staged piece of an upload holds. */
export const PIECE_MAX_BYTES = 8 * 1024 * 1024;
/** A file uploaded whole (an add-on, a file in the file manager). */
export const UPLOAD_WHOLE_MAX_BYTES = 256 * 1024 * 1024;
export const PATH_MAX_CHARS = 4096;
export const CONSOLE_LINE_MAX_CHARS = 4096;
export const STOP_TIMEOUT_MAX_SECONDS = 600;
/** Entries a server's folder that is moved may hold (move-limits.ts). */
export { MOVE_MAX_ENTRIES } from "./move-limits";

/** The presets a container may be made from. */
export const PRESETS = ["minecraft"] as const;
const RESTART_POLICIES = new Set(["no", "always", "unless-stopped", "on-failure"]);
const SPEC_FIELDS = new Set([
  "preset",
  "image",
  "tag",
  "env",
  "ports",
  "labels",
  "restartPolicy",
  "resources",
  "stopTimeout",
  "interactive",
  "routing",
  "proxyOff",
]);
const PROXY_KINDS: readonly unknown[] = ["paper", "fabric", "neoforge"];
/** Labels the host sets itself (the route's proxy kind): never taken from a caller. */
const HOST_LABEL_PREFIX = "aethera.route.";
const ADDON_KINDS = new Set<AddonKind>(["mods", "plugins", "datapacks"]);
const COMPONENTS = new Set<BackupComponent>(["world", "config", "mods", "plugins", "datapacks"]);

const CONTAINER_ID = /^[a-f0-9]{12,64}$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Labels a server's container may carry: the Aethera namespace and nothing a proxy or orchestrator reads. */
const LABEL_NAME = /^aethera\.[a-z0-9][a-z0-9._-]{0,119}$/;
/** What of an event's attributes reaches the caller besides the Aethera labels. */
const EVENT_ATTRIBUTES = new Set(["exitCode", "name", "image", "signal"]);
const SERVER_ID = /^[a-f0-9]{24}$/;
const ARCHIVE_FILE = /\.(tar\.gz|tgz)$/i;
/** What the import folder holds before it is imported. */
const STAGED_FILE =
  /^(upload-([a-z0-9]{1,64}-)?[a-f0-9-]{36}\.tmp|download-\d+-[a-z0-9]+|download-[a-z0-9]{1,64}-[a-f0-9-]{36})$/i;
/** The user a download belongs to, and its id (lowercase: case variants would be one name on some file systems). */
const OWNER = /^[a-z0-9]{1,64}$/;
const DOWNLOAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
/** Not an archive yet: on its way in. */
const NOT_YET_ARCHIVE = /(^upload-.*\.tmp$|^download-|\.part$)/i;

/** Refuses with `message`; `reason` names the refusal for a page that says it in its user's language. */
function refuse(message: string, reason?: string): never {
  throw new HostError("REFUSED", message, reason === undefined ? {} : { reason });
}

// ---------------------------------------------------------------------------
// Single values
// ---------------------------------------------------------------------------

function text(value: unknown, max: number, what: string): string {
  if (typeof value !== "string" || value.length > max || value.includes("\0")) {
    refuse(`${what} is not a text of at most ${max} characters`);
  }
  return value;
}

function whole(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    refuse(`${what} is not a whole number from ${min} to ${max}`);
  }
  return value;
}

function optionalBoolean(value: unknown, what: string): void {
  if (value !== undefined && typeof value !== "boolean") refuse(`${what} is not true or false`);
}

function plainObject(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse(`${what} is not an object`);
  return value as Record<string, unknown>;
}

function server(ref: unknown): ServerRef {
  assertServerRef(ref);
  for (const part of [ref.id, ref.projectKey, ref.identifier]) {
    if (part.length > 64) throw new HostError("INVALID_SERVER_REF", "Not a valid server reference");
  }
  return ref;
}

/** A server a route may lead to, or that is deployed as a routed one: its name parts as the panel makes them (rules/routing.ts). */
function routableServer(ref: unknown): ServerRef {
  const checked = server(ref);
  if (!isRoutableServer(checked)) {
    throw new HostError("INVALID_SERVER_REF", "Not a server a route can lead to: its project key or identifier holds more than a-z, 0-9 and -");
  }
  return checked;
}

/** A server whose id names a folder of its own (its backups): 24 hex characters. */
function serverWithId(ref: unknown): ServerRef {
  const checked = server(ref);
  if (!SERVER_ID.test(checked.id)) refuse("Not a server id");
  return checked;
}

/**
 * The stream, passed on until it has brought more than an upload may hold
 * (AETHERA_MAX_UPLOAD_BYTES, or `max`); then it fails with TOO_LARGE, and
 * `tooLarge` says why.
 */
function capped(
  stream: unknown,
  max = uploadMaxBytes(),
  tooLarge = () => new HostError("TOO_LARGE", `An upload holds at most ${sizeText(max)}`, { limit: max }),
): ReadableStream<Uint8Array> {
  if (!(stream instanceof ReadableStream)) refuse("Not a stream");
  let seen = 0;
  return (stream as ReadableStream<Uint8Array>).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > max) {
          controller.error(tooLarge());
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

function path(value: unknown): string {
  return text(value, PATH_MAX_CHARS, "A path");
}

function containerId(value: unknown): string {
  if (typeof value !== "string" || !CONTAINER_ID.test(value)) refuse("Not a container id");
  return value;
}

function components(value: unknown): BackupComponent[] {
  if (
    !Array.isArray(value) ||
    value.length > COMPONENTS.size ||
    value.some((c) => !COMPONENTS.has(c as BackupComponent))
  ) {
    refuse("Not a list of backup components");
  }
  return value as BackupComponent[];
}

function data(value: unknown, max: number, what: string): Uint8Array {
  if (!(value instanceof Uint8Array)) refuse(`${what} is not bytes`);
  if (value.byteLength > max) throw new HostError("TOO_LARGE", `${what} holds at most ${sizeText(max)}`, { limit: max });
  return value;
}

// ---------------------------------------------------------------------------
// A server's folder on its way between hosts
// ---------------------------------------------------------------------------

/**
 * A receive of a move, checked: its id, what is expected, and the options
 * (nothing but those two); no more of the stream is let through than a tar
 * of what is expected can hold (move-limits.ts). A stream that is refused is
 * let go of unread.
 */
function guardedReceive(host: Host): HostTransfer["receiveServer"] {
  return async (moveId, stream, options) => {
    if (!(stream instanceof ReadableStream)) refuse("Not a stream");
    let expected: { entries: number; bytes: number };
    try {
      assertMoveId(moveId);
      expected = receiveExpect(options);
    } catch (err) {
      await stream.cancel().catch(() => {});
      throw err;
    }
    return host.transfer.receiveServer(moveId, cappedToTar(stream, expected), options);
  };
}

// ---------------------------------------------------------------------------
// Names in the backup directory
// ---------------------------------------------------------------------------

/**
 * "<server id>/<archive>" or "imports/<archive>": an archive that is there to
 * be used; or a copy on its way into a restore ("restores/<uuid>.tar.gz").
 */
function archiveLocation(value: unknown): string {
  const location = text(value, 512, "A backup location");
  if (isRestoreCopyLocation(location)) return location;
  const parts = location.split("/");
  if (
    parts.length !== 2 ||
    !(SERVER_ID.test(parts[0]) || parts[0] === "imports") ||
    !isPlainName(parts[1]) ||
    parts[1].startsWith(".") ||
    NOT_YET_ARCHIVE.test(parts[1])
  ) {
    refuse("Not the location of a backup archive");
  }
  return location;
}

/** "imports/upload-…" or "imports/download-…": what an import takes in. */
function stagedLocation(value: unknown): string {
  const location = text(value, 512, "A staged upload");
  const parts = location.split("/");
  if (parts.length !== 2 || parts[0] !== "imports" || !STAGED_FILE.test(parts[1])) {
    refuse("Not an upload in the import folder");
  }
  return location;
}

/**
 * Where an archive from elsewhere may be put: a server's archive (a backup
 * that moves with its server) or a copy on its way into a restore. Never an
 * import, which belongs to the panel's machine.
 */
function receivedLocation(value: unknown): string {
  const location = text(value, 512, "A backup location");
  if (isRestoreCopyLocation(location)) return location;
  const parts = location.split("/");
  if (parts.length !== 2 || !SERVER_ID.test(parts[0])) refuse("Not a place an archive may be put");
  archiveFilename(parts[1]);
  if (NOT_YET_ARCHIVE.test(parts[1])) refuse("Not a place an archive may be put");
  return location;
}

function archiveFilename(value: unknown): string {
  if (!isPlainName(value) || value.length > 200 || value.startsWith(".") || !ARCHIVE_FILE.test(value)) {
    refuse("Not the file name of a backup archive");
  }
  return value;
}

// ---------------------------------------------------------------------------
// A container spec
// ---------------------------------------------------------------------------

function memoryLimit(value: unknown): void {
  const memory = plainObject(value, "The memory setting");
  for (const key of Object.keys(memory)) {
    if (key !== "limit" && key !== "reservation") refuse(`Memory setting "${key}" is not taken`);
    const v = memory[key];
    if (typeof v === "number") whole(v, 0, 2 ** 50, "A memory limit");
    else if (typeof v !== "string" || !/^\d{1,12}[bkmg]?$/i.test(v)) refuse("Not a memory limit");
  }
}

function cpuLimit(value: unknown): void {
  const cpu = plainObject(value, "The CPU setting");
  for (const key of Object.keys(cpu)) {
    if (key !== "nanoCpus" && key !== "shares") refuse(`CPU setting "${key}" is not taken`);
    whole(cpu[key], 0, 1024 * 1_000_000_000, "A CPU limit");
  }
}

function spec(value: unknown): ContainerSpec {
  const s = plainObject(value, "A container spec");
  for (const key of Object.keys(s)) {
    if (!SPEC_FIELDS.has(key)) refuse(`A container spec does not take "${key}"`);
  }
  if (s.preset !== undefined && !(PRESETS as readonly unknown[]).includes(s.preset)) {
    refuse("Not a preset a container is made from");
  }
  if (s.image !== undefined && !isImageReference(s.image, IMAGE_MAX_LENGTH)) {
    refuse("Not an image name");
  }
  if (s.tag !== undefined && (typeof s.tag !== "string" || !TAG.test(s.tag))) refuse("Not an image tag");

  if (s.env !== undefined) {
    const env = plainObject(s.env, "The environment");
    const entries = Object.entries(env);
    if (entries.length > 256) refuse("Too many environment variables");
    let total = 0;
    for (const [name, v] of entries) {
      if (!ENV_NAME.test(name)) refuse("Not the name of an environment variable");
      total += text(v, 32 * 1024, "An environment variable").length;
    }
    if (total > 256 * 1024) refuse("The environment is too large");
  }

  if (s.ports !== undefined) {
    if (!Array.isArray(s.ports) || s.ports.length > 16) refuse("Not a list of at most 16 ports");
    for (const port of s.ports) {
      const p = plainObject(port, "A port");
      for (const key of Object.keys(p)) {
        if (key !== "container" && key !== "host" && key !== "protocol") refuse(`A port does not take "${key}"`);
      }
      whole(p.container, 1, 65535, "A port");
      if (p.host !== undefined) whole(p.host, 1, 65535, "A port");
      if (p.protocol !== undefined && p.protocol !== "tcp" && p.protocol !== "udp") refuse("Not a protocol");
    }
  }

  if (s.labels !== undefined) {
    const labels = Object.entries(plainObject(s.labels, "The labels"));
    if (labels.length > 64) refuse("Too many labels");
    for (const [name, v] of labels) {
      if (!LABEL_NAME.test(name)) refuse("Not the name of a label");
      text(v, 1024, "A label");
    }
  }

  if (s.restartPolicy !== undefined && !RESTART_POLICIES.has(s.restartPolicy as string)) {
    refuse("Not a restart policy");
  }

  if (s.resources !== undefined) {
    const resources = plainObject(s.resources, "The resources");
    for (const key of Object.keys(resources)) {
      if (key === "memory") memoryLimit(resources.memory);
      else if (key === "cpu") cpuLimit(resources.cpu);
      else refuse(`A resource "${key}" is not taken`);
    }
  }

  if (s.stopTimeout !== undefined) whole(s.stopTimeout, 0, STOP_TIMEOUT_MAX_SECONDS, "A stop timeout");
  optionalBoolean(s.interactive, "Interactive");

  if (s.routing !== undefined) {
    const routing = plainObject(s.routing, "The routing");
    for (const key of Object.keys(routing)) if (key !== "proxy") refuse(`The routing does not take "${key}"`);
    if (routing.proxy !== "none" && !PROXY_KINDS.includes(routing.proxy)) refuse("Not a proxy kind");
  }
  if (s.proxyOff !== undefined && !PROXY_KINDS.includes(s.proxyOff)) refuse("Not a proxy kind");

  // The labels under aethera.route. are the host's to set: left out here, not refused.
  if (s.labels !== undefined) {
    const kept = Object.entries(s.labels as Record<string, string>).filter(([name]) => !name.startsWith(HOST_LABEL_PREFIX));
    return { ...s, labels: Object.fromEntries(kept) } as ContainerSpec;
  }
  return s as ContainerSpec;
}

/** A routing wish: exactly a domain and routes of a name and a server each; never a hostname or a backend. */
function wish(value: unknown): RoutingWish {
  const w = plainObject(value, "A routing wish");
  for (const key of Object.keys(w)) if (key !== "domain" && key !== "routes") refuse(`A routing wish does not take "${key}"`);
  if (!("domain" in w) || !("routes" in w)) refuse("A routing wish needs a domain and routes");
  if (w.domain !== null && (typeof w.domain !== "string" || normaliseDomain(w.domain) !== w.domain)) {
    refuse("Not a domain");
  }
  if (!Array.isArray(w.routes) || w.routes.length > ROUTES_MAX) refuse(`Not a list of at most ${ROUTES_MAX} routes`);
  if (w.domain === null && w.routes.length > 0) refuse("Routes need a domain");
  const names = new Set<string>();
  const routes = w.routes.map((one: unknown) => {
    const r = plainObject(one, "A route");
    for (const key of Object.keys(r)) if (key !== "name" && key !== "server") refuse(`A route does not take "${key}"`);
    if (typeof r.name !== "string" || !ROUTE_NAME.test(r.name)) refuse("Not a route name");
    if (names.has(r.name)) refuse("A route name twice");
    names.add(r.name);
    return { name: r.name, server: routableServer(r.server) };
  });
  return { domain: w.domain as string | null, routes };
}

function noArguments(extra: unknown[], what: string): void {
  if (extra.length > 0) refuse(`${what} takes no arguments`);
}

function removal(value: unknown): ContainerRemoval {
  const how = plainObject(value, "How a container is removed");
  if (how.mode === "force") return { mode: "force" };
  if (how.mode === "stopped") return { mode: "stopped" };
  if (how.mode === "graceful" || how.mode === "replace") {
    return {
      mode: how.mode,
      stopTimeoutSeconds: whole(how.stopTimeoutSeconds, 0, STOP_TIMEOUT_MAX_SECONDS, "A stop timeout"),
    };
  }
  refuse("Not a way to remove a container");
}

/** The labels a server's container carries, naming a server. */
export function isServerContainer(labels: Record<string, string> | undefined): boolean {
  return (
    !!labels &&
    labels["aethera.type"] === "minecraft" &&
    isPlainName(labels["aethera.project"]) &&
    isPlainName(labels["aethera.identifier"]) &&
    !labels["aethera.project"].startsWith(".") &&
    !labels["aethera.identifier"].startsWith(".")
  );
}

// ---------------------------------------------------------------------------
// Other arguments
// ---------------------------------------------------------------------------

function addonKind(value: unknown): AddonKind {
  if (!ADDON_KINDS.has(value as AddonKind)) refuse("Not a kind of add-on");
  return value as AddonKind;
}

/** What a file name an add-on may not have is refused as (ADDON_NAME). */
const NOT_AN_ADDON_NAME = "Not the file name of an add-on";

function addonFilename(value: unknown): string {
  if (!isPlainName(value) || value.length > 255) refuse(NOT_AN_ADDON_NAME, "ADDON_NAME");
  return value;
}

/**
 * The kind and the name of an add-on that is to arrive, checked before
 * anything of it does: a plain name that is not hidden (".disabled" is the
 * folder of what is switched off), of a kind there is.
 */
export function checkAddonUpload(kind: unknown, filename: unknown): void {
  addonKind(kind);
  if (addonFilename(filename).startsWith(".")) refuse(NOT_AN_ADDON_NAME, "ADDON_NAME");
}

function query(value: unknown): TextFileQuery {
  const q = plainObject(value, "A search");
  path(q.folder);
  whole(q.depth, 0, 8, "A depth");
  if (!Array.isArray(q.extensions) || q.extensions.length > 32) refuse("Not a list of extensions");
  for (const e of q.extensions) {
    if (typeof e !== "string" || !/^[a-z0-9]{1,16}$/.test(e)) refuse("Not an extension");
  }
  optionalBoolean(q.skipTopLevel, "Skip top level");
  whole(q.maxBytes, 0, TEXT_FILE_MAX_BYTES, "A size");
  whole(q.limit, 1, 1000, "A number of files");
  return q as unknown as TextFileQuery;
}

function textOptions(value: unknown): { maxBytes?: number } | undefined {
  if (value === undefined) return undefined;
  const o = plainObject(value, "The options");
  if (o.maxBytes !== undefined) whole(o.maxBytes, 0, TEXT_FILE_MAX_BYTES, "A size");
  return o as { maxBytes?: number };
}

function job(value: unknown): BackupJob {
  const j = plainObject(value, "A backup job");
  if (j.type === "backup:create") {
    serverWithId(j.server);
    archiveFilename(j.filename);
    components(j.components);
  } else if (j.type === "backup:restore") {
    server(j.server);
    archiveLocation(j.location);
    components(j.components);
  } else if (j.type === "backup:import") {
    stagedLocation(j.staged);
    text(j.filename, 512, "A file name");
  } else {
    // world:convert is refused here too: a world zip is converted only on
    // the panel's machine, where its upload is kept. A node is never asked
    // to, and its runner takes no new kind of job (no runner protocol change).
    refuse("Not a kind of backup job");
  }
  return j as unknown as BackupJob;
}

// ---------------------------------------------------------------------------
// The guarded host
// ---------------------------------------------------------------------------

/** How many containers listing inspects at once. */
const INSPECTS_AT_ONCE = 8;

/** `work` for every item, at most `atOnce` at a time; the results in the items' order. */
async function inTurns<T, R>(items: T[], atOnce: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return results;
}

export interface GuardOptions {
  /**
   * Repositories a server's container may run besides itzg/minecraft-server
   * (the node's own AETHERA_ALLOWED_IMAGES). Nothing else is deployed or
   * pulled, whoever orders it.
   */
  allowedImages?: readonly string[];
}

export function guardHost(host: Host, options: GuardOptions = {}): Host {
  const c = host.containers;
  const allowed = options.allowedImages ?? [];

  function allowedImage(image: string): void {
    if (!isAllowedImage(image, allowed)) {
      refuse("This image is not allowed on this node (AETHERA_ALLOWED_IMAGES of its runner)");
    }
  }

  /** The container, if it is a server's container on this host; refused otherwise. */
  async function serverContainer(id: unknown): Promise<string> {
    const checked = containerId(id);
    const seen = await c.inspect(checked);
    // Gone, as Docker would say: the panel's rules for a container that is
    // gone (build a new one, take the server as stopped) read this code.
    if (!seen) throw new HostError("CONTAINER_NOT_FOUND", "There is no such container");
    if (!isServerContainer(seen.labels)) refuse("Not the container of a server");
    return checked;
  }

  return {
    id: host.id,

    containers: {
      deploy: async (ref, s) => {
        const checked = spec(s);
        if (checked.image !== undefined) allowedImage(checked.image);
        return c.deploy(checked.routing ? routableServer(ref) : server(ref), checked);
      },
      async inspect(id) {
        const seen = await c.inspect(containerId(id));
        // Another container is no business of the panel's: as if there were none.
        return seen && isServerContainer(seen.labels) ? seen : null;
      },
      async givenEnv(id) {
        const checked = containerId(id);
        const seen = await c.inspect(checked);
        // As for inspect: another container's env is no business of the panel's.
        if (!seen || !isServerContainer(seen.labels)) return null;
        return c.givenEnv(checked);
      },
      start: async (id) => c.start(await serverContainer(id)),
      stop: async (id, timeout) => {
        whole(timeout, 0, STOP_TIMEOUT_MAX_SECONDS, "A stop timeout");
        return c.stop(await serverContainer(id), timeout);
      },
      remove: async (id, how) => {
        const checked = removal(how);
        return c.remove(await serverContainer(id), checked);
      },
      // Only the servers' containers, by their labels as everywhere else: what
      // else runs on the host is not the caller's to see. A few looked at at
      // a time, however many containers the host has.
      list: async (options) => {
        if (options !== undefined) optionalBoolean(plainObject(options, "The options").all, "All");
        const all = await c.list(options);
        const labels = await inTurns(all, INSPECTS_AT_ONCE, (one) => c.inspect(one.id).catch(() => null));
        return all.filter((_one, i) => isServerContainer(labels[i]?.labels));
      },
      listRunningServers: async () =>
        (await c.listRunningServers()).filter((one) => isServerContainer(one.labels)),
      pullImage: async (image) => {
        if (!isImageReference(image)) refuse("Not an image name");
        allowedImage(image);
        return c.pullImage(image);
      },
      sendLine: async (id, line) => {
        const checked = text(line, CONSOLE_LINE_MAX_CHARS, "A console line");
        if (/[\r\n]/.test(checked)) refuse("A console line is one line");
        return c.sendLine(await serverContainer(id), checked);
      },
      tailLogs: async (id, lines) => {
        whole(lines, 1, 5000, "A number of lines");
        return c.tailLogs(await serverContainer(id), lines);
      },
      followLogs: async (id, options, sink) => {
        whole(plainObject(options, "The options").tail, 0, 5000, "A number of lines");
        return c.followLogs(await serverContainer(id), options, sink);
      },
      metrics: async (id) => c.metrics(await serverContainer(id)),
      followMetrics: async (id, sink) => c.followMetrics(await serverContainer(id), sink),
      watchEvents: (sink) =>
        c.watchEvents({
          onEvent(event) {
            if (!isServerContainer(event.attributes)) return;
            const attributes = Object.fromEntries(
              Object.entries(event.attributes).filter(
                ([key]) => key.startsWith("aethera.") || EVENT_ATTRIBUTES.has(key),
              ),
            );
            sink.onEvent({ ...event, attributes });
          },
          onError: (err) => sink.onError(err),
        }),
    },

    ports: {
      check: async (port, options) => {
        whole(port, 1, 65535, "A port");
        if (options !== undefined) {
          const o = plainObject(options, "The options");
          if (o.ignoreContainerId !== undefined) containerId(o.ignoreContainerId);
          optionalBoolean(o.quick, "Quick");
          if (o.protocol !== undefined && o.protocol !== "tcp" && o.protocol !== "udp") {
            refuse("A port's protocol is tcp or udp");
          }
        }
        return host.ports.check(port, options);
      },
    },

    serverDir: {
      ensure: async (ref) => host.serverDir.ensure(server(ref)),
      size: async (ref) => host.serverDir.size(server(ref)),
      remove: async (ref) => host.serverDir.remove(server(ref)),
      locate: async (ref) => host.serverDir.locate(server(ref)),
    },

    files: {
      tree: async (ref) => host.files.tree(server(ref)),
      read: async (ref, p) => host.files.read(server(ref), path(p)),
      write: async (ref, p, content) => {
        server(ref);
        path(p);
        if (typeof content !== "string") refuse("The content is not text");
        if (Buffer.byteLength(content) > TEXT_FILE_MAX_BYTES) {
          throw new HostError("TOO_LARGE", `A text file holds at most ${sizeText(TEXT_FILE_MAX_BYTES)}`, {
            limit: TEXT_FILE_MAX_BYTES,
          });
        }
        return host.files.write(ref, p, content);
      },
      remove: async (ref, p) => host.files.remove(server(ref), path(p)),
      upload: async (ref, p, bytes) =>
        host.files.upload(server(ref), path(p), data(bytes, UPLOAD_WHOLE_MAX_BYTES, "A file")),
      uploadStream: async (ref, p, stream) => host.files.uploadStream(server(ref), path(p), capped(stream)),
      move: async (ref, from, to) => host.files.move(server(ref), path(from), path(to)),
      download: async (ref, p) => host.files.download(server(ref), path(p)),
      downloadZip: async (ref, p) => host.files.downloadZip(server(ref), path(p)),
    },

    textFiles: {
      read: async (ref, p, options) => host.textFiles.read(server(ref), path(p), textOptions(options)),
      write: async (ref, p, content, options) => {
        server(ref);
        path(p);
        text(content, TEXT_FILE_MAX_BYTES, "A text file");
        return host.textFiles.write(ref, p, content, textOptions(options));
      },
      create: async (ref, name, content, owner) => {
        server(ref);
        if (!isPlainName(name) || name.length > 255) refuse("Not a file name");
        text(content, TEXT_FILE_MAX_BYTES, "A text file");
        if (owner !== undefined) {
          const o = plainObject(owner, "An owner");
          whole(o.uid, 0, 2 ** 31 - 1, "A user id");
          whole(o.gid, 0, 2 ** 31 - 1, "A group id");
        }
        return host.textFiles.create(ref, name, content, owner);
      },
      find: async (ref, q) => host.textFiles.find(server(ref), query(q)),
    },

    addons: {
      list: async (ref, kind) => host.addons.list(server(ref), addonKind(kind)),
      upload: async (ref, kind, filename, bytes) =>
        host.addons.upload(
          server(ref),
          addonKind(kind),
          addonFilename(filename),
          data(bytes, ADDON_MAX_BYTES, "An add-on"),
        ),
      uploadStream: async (ref, kind, filename, stream) => {
        if (!(stream instanceof ReadableStream)) refuse("Not a stream");
        // An add-on that is refused is let go of unread; a hidden name is not
        // one an add-on arrives under (checkAddonUpload).
        let checked: [ServerRef, AddonKind, string];
        try {
          checked = [server(ref), addonKind(kind), addonFilename(filename)];
          if (checked[2].startsWith(".")) refuse(NOT_AN_ADDON_NAME, "ADDON_NAME");
        } catch (err) {
          await stream.cancel().catch(() => {});
          throw err;
        }
        const tooLarge = () =>
          new HostError("TOO_LARGE", `An add-on holds at most ${sizeText(ADDON_MAX_BYTES)}`, { limit: ADDON_MAX_BYTES });
        return host.addons.uploadStream(...checked, capped(stream, ADDON_MAX_BYTES, tooLarge));
      },
      remove: async (ref, kind, filename) =>
        host.addons.remove(server(ref), addonKind(kind), addonFilename(filename)),
      setEnabled: async (ref, kind, filename, enabled) => {
        if (typeof enabled !== "boolean") refuse("Enabled is not true or false");
        return host.addons.setEnabled(server(ref), addonKind(kind), addonFilename(filename), enabled);
      },
    },

    backups: {
      create: async (ref, options) => {
        const o = plainObject(options, "The options");
        archiveFilename(o.filename);
        components(o.components);
        return host.backups.create(serverWithId(ref), options);
      },
      restore: async (ref, location, wanted) => {
        server(ref);
        archiveLocation(location);
        if (wanted !== undefined) components(wanted);
        return host.backups.restore(ref, location, wanted);
      },
      remove: async (location) => host.backups.remove(archiveLocation(location)),
      analyse: async (location) => host.backups.analyse(archiveLocation(location)),
      size: async (location) => host.backups.size(archiveLocation(location)),
      read: async (location, offset, length) => {
        archiveLocation(location);
        whole(offset, 0, Number.MAX_SAFE_INTEGER, "An offset");
        whole(length, 1, READ_MAX_BYTES, "A length");
        return host.backups.read(location, offset, length);
      },
      open: async (location, by) => host.backups.open(archiveLocation(location), by),
      receive: async (location, stream, options) => {
        receivedLocation(location);
        if (options !== undefined) {
          const o = plainObject(options, "The options");
          if (o.size !== undefined) whole(o.size, 0, Number.MAX_SAFE_INTEGER, "A size");
        }
        return host.backups.receive(location, stream, options);
      },
      importArchive: async (staged, filename) => {
        stagedLocation(staged);
        text(filename, 512, "A file name");
        return host.backups.importArchive(staged, filename);
      },
      stageStream: async (stream, by) => {
        if (!(stream instanceof ReadableStream)) refuse("Not a stream");
        // A download that is refused is let go of unread.
        let download: { owner: string; id: string; size: number; grows?: boolean };
        try {
          const b = plainObject(by, "The download");
          if (typeof b.owner !== "string" || !OWNER.test(b.owner)) refuse("Not a user a download can belong to");
          if (typeof b.id !== "string" || !DOWNLOAD_ID.test(b.id)) refuse("Not a download id");
          if (b.grows !== undefined && typeof b.grows !== "boolean") refuse("Not whether a download grows");
          download = {
            owner: b.owner,
            id: b.id,
            size: whole(b.size, 0, Number.MAX_SAFE_INTEGER, "A size"),
            ...(b.grows === true ? { grows: true } : {}),
          };
        } catch (err) {
          await stream.cancel().catch(() => {});
          throw err;
        }
        return host.backups.stageStream(capped(stream), download);
      },
      stagedDownloads: async (owner) => {
        if (typeof owner !== "string" || !OWNER.test(owner)) refuse("Not a user a download can belong to");
        return host.backups.stagedDownloads(owner);
      },
      removeStaged: async (staged) => host.backups.removeStaged(stagedLocation(staged)),
      sweepStaged: async (maxAgeMs) => {
        whole(maxAgeMs, 60_000, 365 * 24 * 3600 * 1000, "An age");
        return host.backups.sweepStaged(maxAgeMs);
      },
      runJob: async (j, sink) => host.backups.runJob(job(j), sink),
    },

    transfer: {
      markServer: async (moveId, ref) => {
        assertMoveId(moveId);
        return host.transfer.markServer(moveId, server(ref));
      },
      unmarkServer: async (moveId, ref) => {
        assertMoveId(moveId);
        return host.transfer.unmarkServer(moveId, server(ref));
      },
      listServer: async (ref) => host.transfer.listServer(server(ref)),
      sendServer: async (ref, by) => host.transfer.sendServer(server(ref), by),
      receiveServer: guardedReceive(host),
      listReceived: async (moveId) => host.transfer.listReceived(assertMoveId(moveId)),
      placeReceived: async (moveId, ref) => {
        assertMoveId(moveId);
        return host.transfer.placeReceived(moveId, server(ref));
      },
      withdrawPlaced: async (moveId, ref) => {
        assertMoveId(moveId);
        return host.transfer.withdrawPlaced(moveId, server(ref));
      },
      discardReceived: async (moveId) => host.transfer.discardReceived(assertMoveId(moveId)),
      setAside: async (moveId, folder) => host.transfer.setAside(assertMoveId(moveId), assertFolderName(folder)),
      restoreAside: async (moveId, folder) =>
        host.transfer.restoreAside(assertMoveId(moveId), assertFolderName(folder)),
      asideSize: async (moveId) => host.transfer.asideSize(assertMoveId(moveId)),
      removeAside: async (moveId) => host.transfer.removeAside(assertMoveId(moveId)),
      checksumArchive: async (location) => host.transfer.checksumArchive(archiveLocation(location)),
    },

    routing: {
      apply: async (w) => host.routing.apply(wish(w)),
      status: async (...extra) => {
        noArguments(extra, "Routing status");
        return host.routing.status();
      },
      restartRouter: async (...extra) => {
        noArguments(extra, "Restarting the router");
        return host.routing.restartRouter();
      },
    },

    firewall: {
      status: async (...extra) => {
        noArguments(extra, "Firewall status");
        return host.firewall.status();
      },
    },

    system: host.system,
  };
}
