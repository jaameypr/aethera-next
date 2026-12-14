import "server-only";

import { HttpError } from "@/lib/api/errors";

/**
 * How often a user may ask the panel for the DNS check (issue #94): each
 * check makes the panel's resolver look up several names. DNS_CHECKS_PER_MINUTE
 * calls in any minute, counted per user in this process; every call counts,
 * a refused one too.
 */

export const DNS_CHECKS_PER_MINUTE = 5;
const WINDOW_MS = 60_000;
/** Users kept at most; past it the one whose last call is oldest is forgotten. */
const USERS_MAX = 1000;

export const DNS_CHECK_LIMIT = "DNS_CHECK_LIMIT";

/** 429 DNS_CHECK_LIMIT, with the seconds until the next turn. */
export class DnsCheckLimitError extends HttpError {
  constructor(public readonly retryAfterSeconds: number) {
    super(429, `At most ${DNS_CHECKS_PER_MINUTE} DNS checks a minute: try again in ${retryAfterSeconds} s`, DNS_CHECK_LIMIT);
    this.name = "DnsCheckLimitError";
  }
}

const state = globalThis as typeof globalThis & { __aetheraDnsCheckTurns?: Map<string, number[]> };
const turns = (): Map<string, number[]> => (state.__aetheraDnsCheckTurns ??= new Map());

/** Forgets every user's calls (tests). */
export function forgetDnsCheckTurns(): void {
  turns().clear();
}

/** Takes one of the user's turns, or refuses (DnsCheckLimitError) when they had their calls this minute. */
export function takeDnsCheckTurn(userId: string, now = Date.now()): void {
  const all = turns();
  const recent = (all.get(userId) ?? []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= DNS_CHECKS_PER_MINUTE) {
    all.set(userId, recent);
    throw new DnsCheckLimitError(Math.max(1, Math.ceil((recent[0] + WINDOW_MS - now) / 1000)));
  }
  recent.push(now);
  // Most recent last: the map's order is who called last.
  all.delete(userId);
  all.set(userId, recent);
  while (all.size > USERS_MAX) {
    const oldest = all.keys().next().value;
    if (oldest === undefined) break;
    all.delete(oldest);
  }
}
