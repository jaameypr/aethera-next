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

export function errorResponse(error: unknown) {
  if (error instanceof HttpError) {
    const body: Record<string, unknown> = { error: error.message };
    if (error.code) body.code = error.code;
    if (error instanceof VersionUpdateAvailableError) {
      body.current = error.current;
      body.latest = error.latest;
    }
    return Response.json(body, { status: error.statusCode });
  }
  // The request was fine; the host it is about could not be asked.
  if (isHostError(error) && error.code === "HOST_UNREACHABLE") {
    return Response.json({ error: error.message, code: error.code }, { status: 503 });
  }
  if (isHostError(error) && error.code === "TOO_LARGE") {
    return Response.json({ error: error.message, code: error.code }, { status: 413 });
  }
  if (isHostError(error) && error.code === "NOT_FOUND") {
    return Response.json({ error: error.message, code: error.code }, { status: 404 });
  }
  // The host's own refusals, and the panel's own messages, as they are (with
  // no path of the host in them).
  if (isHostError(error)) {
    return Response.json(
      { error: withoutHostPaths(error.message), code: error.code },
      { status: 400 },
    );
  }
  if (isPanelMessage(error)) {
    console.error("Unhandled error:", error);
    return Response.json({ error: withoutHostPaths(error.message) }, { status: 400 });
  }
  // Anything else (the file system, the database, Docker, a library, a bug):
  // the client is told one generic text, the log gets the whole of it.
  console.error("Unhandled error:", error);
  return Response.json({ error: INTERNAL_ERROR_TEXT, code: INTERNAL_ERROR }, { status: 500 });
}

export const INTERNAL_ERROR = "INTERNAL_ERROR";
export const INTERNAL_ERROR_TEXT = "Internal error";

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
