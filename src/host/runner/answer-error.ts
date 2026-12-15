import { errorCode, type HostErrorDetail, type RoomFigures } from "../errors";
import { withoutHostPaths } from "../paths";
import type { AnswerError } from "../protocol/messages";

/**
 * How a runner of either role names a failure to the panel. It lives apart
 * from the servers runner's handlers (handlers.ts re-exports it), so a
 * runner built without them names failures the same way.
 */

const CODE = /^[A-Z][A-Z_]{0,63}$/;

/**
 * What the panel is told of a failure: a code it reads (the host's own, or
 * the one Docker's library gave) and a message without a path of the node;
 * with `detail`, to a panel that takes it (Order.detail), also what the
 * failure names besides.
 */
export function answerError(err: unknown, detail = false): AnswerError {
  return { ...told(err), ...(detail ? detailOf(err) : {}) };
}

const size = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isRoom(value: unknown): value is RoomFigures {
  const r = value as Partial<RoomFigures> | null | undefined;
  return (
    typeof r === "object" &&
    r !== null &&
    (r.unit === "bytes" || r.unit === "inodes") &&
    [r.needed, r.free, r.promised].every((n) => size(n))
  );
}

/** What a failure names besides its code and text, as far as the panel takes it. */
function detailOf(err: unknown): HostErrorDetail {
  const { reason, limit, room } = (err ?? {}) as Record<keyof HostErrorDetail, unknown>;
  return {
    ...(typeof reason === "string" && CODE.test(reason) ? { reason } : {}),
    ...(size(limit) ? { limit } : {}),
    ...(isRoom(room) ? { room: { unit: room.unit, needed: room.needed, free: room.free, promised: room.promised } } : {}),
  };
}

function told(err: unknown): { code: string; message: string } {
  const message = withoutHostPaths(err instanceof Error ? err.message : String(err)).slice(0, 400);
  const code = errorCode(err);
  if (typeof code === "string" && CODE.test(code)) return { code, message };
  const status = (err as { statusCode?: unknown; cause?: { statusCode?: unknown } } | null) ?? {};
  if (status.statusCode === 404 || status.cause?.statusCode === 404) return { code: "CONTAINER_NOT_FOUND", message };
  if (isUserMessage(err)) return { code: "HOST_MESSAGE", message };
  return { code: "FAILED", message };
}

/** Errors the host throws with a text meant for the user ("Cannot read a directory"). */
const USER_MESSAGE_NAMES = new Set(["Error", "NotAPlainFileError"]);

/**
 * A message the host wrote for the user, as the panel shows one of its own
 * host's (lib/api/errors.ts): a plain error that carries nothing of the
 * system (no code, no errno, no system call, no status).
 */
function isUserMessage(err: unknown): boolean {
  if (!(err instanceof Error) || !err.message || !USER_MESSAGE_NAMES.has(err.name)) return false;
  const e = err as Error & Record<string, unknown>;
  return e.code === undefined && e.errno === undefined && e.syscall === undefined && e.statusCode === undefined;
}
