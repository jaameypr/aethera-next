import { isHostError } from "@/host/errors";
import { withoutHostPaths } from "@/host/paths";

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
  "HELPER_UNREACHABLE",
  "CLOUDNET_UNREACHABLE",
  "REST_AUTH_FAILED",
  "UPDATE_REFUSED",
]);

/** What a client is told about an error: a status, a text, and maybe a code. */
interface PublicError {
  status: number;
  text: string;
  code?: string;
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
    return { status, text: withoutHostPaths(error.message), code: error.code };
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
    return { status: 400, text: withoutHostPaths(error.message) };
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

export function errorResponse(error: unknown) {
  const { status, text, code } = classify(error);
  const body: Record<string, unknown> = { error: text };
  if (code) body.code = code;
  if (error instanceof VersionUpdateAvailableError) {
    body.current = error.current;
    body.latest = error.latest;
  }
  if (error instanceof RoutedServersError) body.count = error.count;
  if (error instanceof OwnsNetworksError) body.networks = error.networks;
  return Response.json(body, { status });
}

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
