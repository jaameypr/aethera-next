import { errorCode, isHostError } from "@/host/errors";
import { withoutHostPaths } from "@/host/paths";
import { formatBytes } from "@/lib/formatters";
import {
  isAccessRefusalCode,
  type AccessRefusal,
  type AccessRefusalCode,
  type AccessRefusalDetails,
} from "@/lib/access-refusals";

export class HttpError extends Error {
  public code?: string;
  constructor(
    public statusCode: number,
    message: string,
    code?: string,
  ) {
    super(message);
    this.name = "HttpError";
    this.code = code;
  }
}

export function badRequest(message = "Bad Request") {
  return new HttpError(400, message);
}

export function unauthorized(message = "Unauthorized") {
  return new HttpError(401, message);
}

export function forbidden(message = "Forbidden") {
  return new HttpError(403, message);
}

export function notFound(message = "Not Found") {
  return new HttpError(404, message);
}

export function conflict(message = "Conflict") {
  return new HttpError(409, message);
}

export class VersionUpdateAvailableError extends HttpError {
  constructor(
    public readonly current: string | null,
    public readonly latest: string,
  ) {
    super(
      409,
      `A newer version (${latest}) is available; current is ${current ?? "none"}.`,
      "VERSION_UPDATE_AVAILABLE",
    );
    this.name = "VersionUpdateAvailableError";
  }
}

/** A players' domain cannot be cleared while routed servers are on the host (or moving to it): how many. */
export class RoutedServersError extends HttpError {
  constructor(public readonly count: number) {
    super(
      409,
      `${count} servers on this host are reached by name: switch them to their own ports first`,
      "ROUTED_SERVERS",
    );
    this.name = "RoutedServersError";
  }
}

/** An account cannot be deleted while it owns CloudNet networks: their names. */
export class OwnsNetworksError extends HttpError {
  constructor(public readonly networks: string[]) {
    super(
      409,
      `This user owns networks (${networks.join(", ")}): disable the account instead of deleting it`,
      "OWNS_NETWORKS",
    );
    this.name = "OwnsNetworksError";
  }
}

/** 409 ROUTE_QUOTA: the project has as many route names on the host as one project may (`limit`). */
export class RouteQuotaError extends HttpError {
  /**
   * `held`: how many of the names counted are held for the project (given up
   * lately). `rename`: refused for a rename, whose old name would be held too.
   * `holds`: whether a name given up is held at all (a hold time above 0);
   * with none, giving one up frees its place at once.
   */
  constructor(
    public readonly limit: number,
    public readonly held = 0,
    public readonly rename = false,
    public readonly holds = true,
  ) {
    super(
      409,
      rename
        ? `A project may have at most ${limit} names on this host, names held for it included; a rename keeps the old name held for it, so it would have one more`
        : `A project may have at most ${limit} names on this host, names it gave up and that are held for it included`,
      "ROUTE_QUOTA",
    );
    this.name = "RouteQuotaError";
  }
}

/** 409 ROUTE_NAME_HELD: another project gave the name up on this host, and it is held for that one `until`. */
export class RouteNameHeldError extends HttpError {
  constructor(public readonly until: Date) {
    super(
      409,
      `Another project gave this name up on this host; it is held for that project until ${until.toISOString()}`,
      "ROUTE_NAME_HELD",
    );
    this.name = "RouteNameHeldError";
  }
}

/**
 * A network's template stays as it is, for the links in it on the node of
 * that name (see networks/template-links): those that were found (with
 * `more`, there may be others), or null where nobody can say.
 */
export class TemplateLinksError extends HttpError {
  constructor(
    public readonly node: string,
    public readonly links: string[] | null,
    public readonly more = false,
  ) {
    super(
      409,
      links
        ? `The template holds links on ${node}, and CloudNet would delete what they lead to: ${links.join(", ")}`
        : `${node} could not say whether the template holds links, and CloudNet would delete what they lead to`,
      links ? "TEMPLATE_HAS_LINKS" : "TEMPLATE_LINKS_UNKNOWN",
    );
    this.name = "TemplateLinksError";
  }
}

/**
 * A server's env refused (400 ENV_KEY_INVALID or ENV_KEY_RESERVED, see
 * reserved-env): the keys it refused, for the page to name them in the
 * user's language.
 */
export class EnvKeysError extends HttpError {
  constructor(
    message: string,
    code: string,
    public readonly keys: string[],
    /** 400 for a key the panel refuses; 409 for one its host's settings refuse (AUTOPAUSE_HARDENED). */
    status = 400,
  ) {
    super(status, message, code);
    this.name = "EnvKeysError";
  }
}

/**
 * 413 IMPORT_LIMIT: a backup import would take its user past the most a user
 * may import (`limit`), with `used` taken already by imports and uploads in
 * progress. A limit of 0: imports are switched off.
 */
export class ImportLimitError extends HttpError {
  constructor(
    public readonly limit: number,
    public readonly used: number,
  ) {
    super(
      413,
      limit === 0
        ? "Backup imports are switched off"
        : `This import would take you past your import limit of ${formatBytes(limit)} (${formatBytes(used)} taken): ` +
            "delete imported backups you no longer need, or ask an admin for a higher limit",
      "IMPORT_LIMIT",
    );
    this.name = "ImportLimitError";
  }
}

/**
 * A refusal of who may do what that a page says in its user's words (see
 * access-refusals): its code, and what it names (PROJECT_LIMIT's limit,
 * INVALID_PERMISSION's entry).
 */
export class AccessRefusalError extends HttpError {
  constructor(
    status: number,
    message: string,
    code: AccessRefusalCode,
    public readonly details: AccessRefusalDetails = {},
  ) {
    super(status, message, code);
    this.name = "AccessRefusalError";
  }
}

/** The refusal an action passes on to its page (`{ refusal }`), or null for any other error. */
export function accessRefusalOf(error: unknown): AccessRefusal | null {
  if (!(error instanceof HttpError) || !isAccessRefusalCode(error.code)) return null;
  return { refusal: error.code, ...(error instanceof AccessRefusalError ? error.details : {}) };
}

/** How the panel says that a node's runner is too old to route by name, wherever it says it. */
export const ROUTING_NEEDS_UPDATE_TEXT = "The runner on this node is too old for routing: update it (Admin → Nodes)";

/** How the panel says that a node's runner is too old to tell the firewall's status. */
export const FIREWALL_NEEDS_UPDATE_TEXT =
  "The runner on this node is too old for the firewall's status: update it (Admin → Nodes)";

/** 409 ROUTING_NEEDS_UPDATE: the node has a players' domain, but its runner cannot route yet. */
export function routingNeedsUpdate(): HttpError {
  return new HttpError(409, ROUTING_NEEDS_UPDATE_TEXT, "ROUTING_NEEDS_UPDATE");
}

export const INTERNAL_ERROR = "INTERNAL_ERROR";
export const INTERNAL_ERROR_TEXT = "Internal error";

/** What the system says when a disk, or a user's share of it, is full. */
const DISK_FULL_CODES: ReadonlySet<string> = new Set(["ENOSPC", "EDQUOT"]);
/** 507 DISK_FULL: a disk filled up while something was written to it. */
const DISK_FULL = "DISK_FULL";
const DISK_FULL_TEXT = "The disk has no room left for this";

/**
 * The host's refusals that are about the state of the node, not the request
 * (409): an order of the other role, and the CloudNet node's own refusals.
 * PATH_REFUSED and RESERVED_PORT are about the request (400).
 */
const CONFLICT_CODES = new Set<string>([
  "WRONG_ROLE",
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
  "NO_DISK_ROOM",
  "FILE_CUT_OFF",
  // The files and backups of a CloudNet node's static services.
  "LINK_REFUSED",
  "FILE_EXISTS",
  "FILE_CHANGED",
  "NOT_TEXT",
  "BACKUP_BUSY",
  "BACKUP_CHANGED",
  "FILES_CHANGING",
  "NOT_ALL_REMOVED",
  "NODE_UPDATING",
  "FILES_HELPER_MISSING",
  "RANGE_TAKEN",
]);

/**
 * What a client is told about an error: a status, a text, and maybe a code
 * and the limit it names in bytes, for a page that says it in its user's
 * language.
 */
interface PublicError {
  status: number;
  text: string;
  code?: string;
  limit?: number;
}

/**
 * The one rule for what a client may see of an error. The panel's own
 * errors (HttpError, the host's refusals, the plain messages the panel
 * writes for the user) keep their text, without a path of the host in it; a
 * request that was malformed is told so; everything else (the file system,
 * the database, Docker, a library, a bug) gets one generic text, and the
 * whole error goes to the server's log.
 */
function classify(error: unknown): PublicError {
  if (error instanceof HttpError) {
    return { status: error.statusCode, text: error.message, code: error.code };
  }
  if (isHostError(error)) {
    // The request was fine; the host it is about could not be asked.
    const status =
      error.code === "HOST_UNREACHABLE"
        ? 503
        : error.code === "TOO_LARGE"
          ? 413
          : error.code === "NOT_FOUND" || error.code === "CONTAINER_NOT_FOUND"
            ? 404
            : CONFLICT_CODES.has(error.code)
              ? 409
              : 400;
    // A refusal named more closely than by its code (NO_DISK_ROOM for a REFUSED) is told by that name.
    const told: PublicError = { status, text: withoutHostPaths(error.message), code: error.reason ?? error.code };
    if (error.limit !== undefined) told.limit = error.limit;
    return told;
  }
  if (DISK_FULL_CODES.has(errorCode(error) ?? "")) {
    // While it was written to, on this machine or on a node: the system's own
    // error, of which the log has the rest.
    console.error("A disk is full:", error);
    return { status: 507, text: DISK_FULL_TEXT, code: DISK_FULL };
  }
  if (error instanceof Error && error.name === "SyntaxError") {
    return { status: 400, text: "The request body is not valid JSON" };
  }
  if (error instanceof Error && error.name === "CastError") {
    return { status: 400, text: "Invalid id" };
  }
  if (error instanceof Error && error.name === "ValidationError") {
    // What the database refused: names of fields and the rule they broke.
    return { status: 400, text: withoutHostPaths(error.message) };
  }
  if (isPanelMessage(error)) {
    console.error("Unhandled error:", error);
    // What it is, where it says so in a code (NotAPlainFileError: NOT_A_PLAIN_FILE).
    const reason = (error as Error & { reason?: unknown }).reason;
    const told: PublicError = { status: 400, text: withoutHostPaths(error.message) };
    if (typeof reason === "string" && REASON.test(reason)) told.code = reason;
    return told;
  }
  console.error("Unhandled error:", error);
  return { status: 500, text: INTERNAL_ERROR_TEXT, code: INTERNAL_ERROR };
}

/**
 * The text a client may be given for an error, by the same rule as
 * errorResponse: for a route or action that answers with a text of its own
 * (a stream event, an action's result). `fallback` is for what is not an
 * error at all.
 */
export function publicErrorMessage(error: unknown, fallback?: string): string {
  if (!(error instanceof Error) && fallback !== undefined) return fallback;
  return classify(error).text;
}

/**
 * What a job may say of the error it failed with, by the same rule as
 * errorResponse: its text, and the code and limit a page says it by in its
 * user's language.
 */
export function publicError(error: unknown): { text: string; code?: string; limit?: number } {
  const { text, code, limit } = classify(error);
  return { text, ...(code ? { code } : {}), ...(limit !== undefined ? { limit } : {}) };
}

export function errorResponse(error: unknown) {
  const { status, text, code, limit } = classify(error);
  const body: Record<string, unknown> = { error: text };
  if (code) body.code = code;
  if (limit !== undefined) body.limit = limit;
  if (error instanceof VersionUpdateAvailableError) {
    body.current = error.current;
    body.latest = error.latest;
  }
  if (error instanceof RoutedServersError) body.count = error.count;
  if (error instanceof OwnsNetworksError) body.networks = error.networks;
  if (error instanceof RouteQuotaError) {
    body.limit = error.limit;
    body.held = error.held;
    body.holds = error.holds;
    if (error.rename) body.rename = true;
  }
  if (error instanceof RouteNameHeldError) body.until = error.until.toISOString();
  if (error instanceof TemplateLinksError) {
    body.node = error.node;
    if (error.links) Object.assign(body, { links: error.links, more: error.more });
  }
  if (error instanceof EnvKeysError) body.keys = error.keys;
  if (error instanceof ImportLimitError) {
    body.limit = error.limit;
    body.used = error.used;
  }
  if (error instanceof AccessRefusalError) Object.assign(body, error.details);
  return Response.json(body, { status });
}

/** A reason a panel's message names itself by: capitals and underscores, as the panel's codes. */
const REASON = /^[A-Z][A-Z_]{0,39}$/;

/** Errors the panel or the host throw with a text meant for the user. */
const PANEL_ERROR_NAMES = new Set(["Error", "NotAPlainFileError"]);

/**
 * A message the panel's own code wrote for the user: a plain Error (or the
 * host's NotAPlainFileError) that carries nothing of the system (no code, no
 * errno, no system call, no status of another program).
 */
function isPanelMessage(error: unknown): error is Error {
  if (!(error instanceof Error) || !error.message) return false;
  if (!PANEL_ERROR_NAMES.has(error.name)) return false;
  const e = error as Error & Record<string, unknown>;
  return (
    e.code === undefined && e.errno === undefined && e.syscall === undefined && e.statusCode === undefined
  );
}
