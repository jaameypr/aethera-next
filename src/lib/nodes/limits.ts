import "server-only";

/**
 * Limits on what reaches the panel from a runner (or anyone posing as one):
 * how large a body may be, and how often an address or a node may call.
 */

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

/** JSON bodies of runner routes. Orders' answers are the largest: a capacity or a version. */
export const JSON_BODY_MAX_BYTES = 64 * 1024;

/**
 * The body of a request, at most `max` bytes. Reads no more than that,
 * whatever Content-Length says: a longer body is refused (413) as soon as
 * it is longer.
 */
export async function readBytes(req: Request, max: number): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > max)) {
    throw new GatewayError(413, "Request body too large");
  }
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new GatewayError(413, "Request body too large");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** A JSON body of at most `max` bytes; 400 for anything that is not JSON. */
export async function readJson(req: Request, max = JSON_BODY_MAX_BYTES): Promise<unknown> {
  const bytes = await readBytes(req, max);
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new GatewayError(400, "Body is not JSON");
  }
}

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

interface Window {
  start: number;
  count: number;
}

/**
 * Three tables: addresses of callers without a session, nodes with one, and
 * the few windows shared by all callers. A flood of the first (addresses can
 * be made up) never crowds out the others: a runner with a session renews
 * it as a node, and the shared windows are never let go of to make room.
 */
type Table = "anonymous" | "nodes" | "shared";

declare global {
  var aetheraRunnerRateLimits: Record<Table, Map<string, Window>> | undefined;
}

function table(name: Table): Map<string, Window> {
  globalThis.aetheraRunnerRateLimits ??= { anonymous: new Map(), nodes: new Map(), shared: new Map() };
  return globalThis.aetheraRunnerRateLimits[name];
}

/** Kept small: a flood of addresses must not make this the thing that fills memory. */
export const MAX_TRACKED = 20_000;

/**
 * Counts a call against `key` and says whether it is still within `limit`
 * calls per `windowMs`. A full table lets go of the window that started
 * first rather than refuse a caller it has not seen. ("shared" holds a fixed
 * few keys and is never full.)
 */
export function withinRate(
  name: Table,
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
): boolean {
  const all = table(name);
  let w = all.get(key);
  if (!w || now - w.start >= windowMs) {
    if (!w && all.size >= MAX_TRACKED) {
      for (const [k, old] of all) if (now - old.start >= windowMs) all.delete(k);
      // Still full: the oldest goes, so the table never grows past its size.
      if (all.size >= MAX_TRACKED) all.delete(all.keys().next().value!);
    }
    // Set anew, so the table stays in the order the windows started.
    all.delete(key);
    w = { start: now, count: 0 };
    all.set(key, w);
  }
  w.count += 1;
  return w.count <= limit;
}

export function resetRateLimits(): void {
  table("anonymous").clear();
  table("nodes").clear();
  table("shared").clear();
}

/**
 * The caller's address as the proxy in front names it (Cloudflare, Caddy),
 * for rate limits only: it can be made up when there is no proxy, which only
 * moves the caller into another window.
 */
export function clientAddress(req: Request): string {
  const named =
    req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return named && named.length <= 64 ? named : "unknown";
}

/** Limits per minute. */
export const RATES = {
  /** Enrollment, per address and over all callers. */
  enroll: { perAddress: 10, overall: 60 },
  /**
   * Opening a session without one (a runner after a restart of either side):
   * per address, and failed attempts over all callers. Nothing per node: a
   * window that anyone may use up in a node's name would keep that node out.
   * A renewal counts as the node's (perNode).
   */
  session: { perAddress: 30, failedOverall: 300 },
  /** Calls with a session, per node (heartbeats, polls, answers, pieces). */
  perNode: 1200,
} as const;

/**
 * The window shared by all callers comes first: a call past it is refused
 * before its address is noted, so at most `overall` addresses a minute are.
 */
export function limitUnauthenticated(req: Request, kind: "enroll"): void {
  const rate = RATES[kind];
  if (
    !withinRate("shared", `${kind}:*`, rate.overall, 60_000) ||
    !withinRate("anonymous", `${kind}:${clientAddress(req)}`, rate.perAddress, 60_000)
  ) {
    throw new GatewayError(429, "Too many requests");
  }
}

/** Opening a session without one: per address. */
export function limitOpeningAddress(req: Request): void {
  if (!withinRate("anonymous", `session:${clientAddress(req)}`, RATES.session.perAddress, 60_000)) {
    throw new GatewayError(429, "Too many requests");
  }
}

/**
 * A failed attempt to open a session (an unknown node, a challenge or proof
 * that does not hold). Only failures count over all callers: a runner that
 * opens its session never uses this up.
 */
export function noteFailedOpening(): void {
  withinRate("shared", "session-failed:*", RATES.session.failedOverall, 60_000);
}

/** More attempts failed this minute than the panel looks up the database for. */
export function openingUnderPressure(now = Date.now()): boolean {
  const w = table("shared").get("session-failed:*");
  return !!w && now - w.start < 60_000 && w.count >= RATES.session.failedOverall;
}

export function limitNode(nodeId: string): void {
  if (!withinRate("nodes", nodeId, RATES.perNode, 60_000)) {
    throw new GatewayError(429, "Too many requests");
  }
}
