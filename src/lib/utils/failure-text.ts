import { withoutHostPaths } from "@/host/paths";

/** The most of a failure's text the activity log keeps. */
export const LOGGED_FAILURE_MAX_CHARS = 400;

/**
 * A failure's text as the activity log keeps it, where every member of the
 * project reads it: without the host's paths, and not longer than
 * LOGGED_FAILURE_MAX_CHARS.
 */
export function failureForLog(text: string): string {
  return withoutHostPaths(text).slice(0, LOGGED_FAILURE_MAX_CHARS);
}
