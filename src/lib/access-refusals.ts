import type { TFunction } from "@/lib/i18n";

/**
 * Refusals of who may do what, that a page says in its user's words
 * (`accessRefusals.*`): an action passes the code on (`{ refusal }`) instead
 * of throwing the server's English text.
 */
export const ACCESS_REFUSAL_CODES = [
  /** Creating a project past the limit of project.create (`limit`). */
  "PROJECT_LIMIT",
  /** Creating a project without project.create. */
  "PROJECT_CREATE_DENIED",
  /** A user or role change would give something the caller does not hold in full. */
  "GRANT_NOT_HELD",
  /** The user or role (or one of its holders) holds something the caller does not. */
  "HOLDS_MORE",
  /** Enabling or disabling one's own account. */
  "OWN_ACCOUNT",
  /** Renaming a role users hold. */
  "ROLE_IN_USE",
  /** Giving a role that does not exist. */
  "UNKNOWN_ROLE",
  /** Giving server permissions the caller does not hold on the server. */
  "ACCESS_NOT_HELD",
  /** Changing the access of someone who holds more on the server than the caller. */
  "ACCESS_HOLDS_MORE",
  /** Changing the access of the project's owner or an admin: the owner's to change. */
  "ACCESS_OWNER_ONLY",
  /** What was checked changed before the write: reload and try again. */
  "CHANGED_MEANWHILE",
] as const;

export type AccessRefusalCode = (typeof ACCESS_REFUSAL_CODES)[number];

/** An action's refusal, as a page reads it: its code, and the limit it names. */
export interface AccessRefusal {
  refusal: AccessRefusalCode;
  limit?: number;
}

const CODES: ReadonlySet<string> = new Set(ACCESS_REFUSAL_CODES);

export function isAccessRefusalCode(code: unknown): code is AccessRefusalCode {
  return typeof code === "string" && CODES.has(code);
}

/** Whether an action's result is a refusal. */
export function isAccessRefusal(result: unknown): result is AccessRefusal {
  return !!result && typeof result === "object" && isAccessRefusalCode((result as { refusal?: unknown }).refusal);
}

/** The refusal in the user's words. */
export function accessRefusalText(t: TFunction, refusal: AccessRefusal): string {
  return t(`accessRefusals.${refusal.refusal}`, { limit: refusal.limit ?? "" });
}
