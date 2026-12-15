import "server-only";

import { HttpError, publicErrorMessage } from "@/lib/api/errors";
import { isHostError } from "@/host/errors";

/** Why a move failed or was refused: its errors, and the codes its page translates. */

/** Another process took the move over: this one stops driving it, silently. */
export class Abandoned extends Error {}

/** Why a move failed, in words for its page (not a fault of the panel's code). */
export const MOVE_FAILED = "MOVE_FAILED";

/** Why a move failed: a code the page translates, with what it needs. */
export class MoveError extends HttpError {
  constructor(
    statusCode: number,
    message: string,
    code: string,
    readonly params?: Record<string, string | number>,
  ) {
    super(statusCode, message, code);
  }
}

export function moveFailure(message: string, code = MOVE_FAILED, params?: Record<string, string | number>): MoveError {
  return new MoveError(409, message, code, params);
}

/** A start on the target that did not come up, with what it logged. */
export class StartFailed extends MoveError {
  constructor(
    message: string,
    readonly lines: string[] = [],
    code: "MOVE_START_FAILED" | "MOVE_NOT_READY" = "MOVE_START_FAILED",
  ) {
    super(409, message, code);
  }
}

/** How a host says a folder does not carry the move's marker (host/local/transfer). */
export const NOT_THE_MOVES_FOLDER_TEXT = "The folder is not this move's";

/** The codes a move's failure is told by (MoveView.errorCode). */
const MOVE_CODES = new Set([
  "PANEL_RESTARTED",
  "SERVER_GONE",
  "MOVE_UNCOPYABLE",
  "NOT_ENOUGH_DISK",
  "MOVE_VERIFY_FAILED",
  "MOVE_FOREIGN_OWNER",
  "BACKUP_VERIFY_FAILED",
  "BACKUP_CHECKSUM_DIFFERS",
  "BACKUP_RUNNING",
  "MOVE_START_FAILED",
  "MOVE_NOT_READY",
  "MOVE_MARK_LOST",
  "MOVE_MARK_MISSING",
  "MOVE_SWITCH_FAILED",
  "HOST_UNREACHABLE",
  "TARGET_REVOKED",
  "NOT_THE_MOVES_FOLDER",
  "MOVE_GIVEN_UP",
  "GIVE_UP_FAILED",
  "REVERT_NOT_STARTED",
  "MOVE_HOST_ERROR",
  "PORT_IN_USE",
  MOVE_FAILED,
]);

export interface MoveFailure {
  /** In English, as the host or the panel said it. */
  error: string;
  errorCode: string;
  errorParams: Record<string, string | number> | null;
}

/** What a failure is called on the move's page. */
export function failureOf(err: unknown): MoveFailure {
  const error = messageOf(err);
  if (err instanceof MoveError) return { error, errorCode: err.code ?? MOVE_FAILED, errorParams: err.params ?? null };
  if (err instanceof HttpError && err.code && MOVE_CODES.has(err.code)) {
    return { error, errorCode: err.code, errorParams: null };
  }
  if (isHostError(err)) {
    if (err.code === "HOST_UNREACHABLE") return { error, errorCode: "HOST_UNREACHABLE", errorParams: null };
    if (err.code === "REFUSED" && err.message.startsWith(NOT_THE_MOVES_FOLDER_TEXT)) {
      return { error, errorCode: "NOT_THE_MOVES_FOLDER", errorParams: null };
    }
    return { error, errorCode: "MOVE_HOST_ERROR", errorParams: null };
  }
  return { error, errorCode: MOVE_FAILED, errorParams: null };
}

export function unreachable(err: unknown): boolean {
  return isHostError(err) && err.code === "HOST_UNREACHABLE";
}

export function notThere(err: unknown): boolean {
  return isHostError(err) && err.code === "NOT_FOUND";
}

export function messageOf(err: unknown): string {
  return publicErrorMessage(err, "The move failed");
}

export const MOVE_PENDING = "MOVE_PENDING";

/** Not started again on the source: its own port 25565 is the router's there now (restartOnSource). */
export const ROUTER_PORT_TAKEN = "ROUTER_PORT";
/** Not started again on the source: it went back there without a port another server reserved meanwhile. */
export const PORT_TAKEN = "PORT_TAKEN";

export const MOVE_SAME_HOST = "MOVE_SAME_HOST";

export const NOT_ENOUGH_DISK = "NOT_ENOUGH_DISK";

export const MOVE_VERIFY_FAILED = "MOVE_VERIFY_FAILED";

/** A server reached by name moves to a host that does not route by name: it needs a port of its own there. */
export const PORT_NEEDED = "PORT_NEEDED";

export const PORT_NEEDED_TEXT =
  "The server is reached by name, which that host does not do: give it a game port of its own there";

/**
 * Going back on a move made before moves kept the server's port
 * (`previousPort`), once the server was switched to a name on the target: its
 * port on the source is known nowhere any more. Switched back to a port of its
 * own, it goes back with that one.
 */
export const ROUTED_SERVER_MOVE = "ROUTED_SERVER_MOVE";

const ROUTED_SERVER_MOVE_TEXT = "Switch this server to its own port before you go back.";

export function routedServerMove(): HttpError {
  return new HttpError(409, ROUTED_SERVER_MOVE_TEXT, ROUTED_SERVER_MOVE);
}

export function failureFields(failure: MoveFailure): Record<string, unknown> {
  return { error: failure.error, errorCode: failure.errorCode, errorParams: failure.errorParams };
}

export const NO_REASON = { error: 1, errorCode: 1, errorParams: 1 } as const;

export const MOVE_MARK_MISSING = "MOVE_MARK_MISSING";
