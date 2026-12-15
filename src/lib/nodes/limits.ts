import "server-only";

/**
 * Limits on what reaches the panel from a runner (or anyone posing as one):
 * how large a body may be, and how often an address or a node may call.
 */

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** More fields of the JSON answer, next to `error`. */
    readonly extra?: Record<string, unknown>,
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
  // With a length given, one buffer of that size, filled as the body comes:
  // a large answer is held once, not in pieces and then again whole.
  if (declared !== null) {
    const out = new Uint8Array(Number(declared));
    let at = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.byteLength > out.byteLength) {
        await reader.cancel().catch(() => {});
        throw new GatewayError(400, "Request body longer than its Content-Length");
      }
      out.set(value, at);
      at += value.byteLength;
    }
    return at === out.byteLength ? out : out.subarray(0, at);
  }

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

/** Bodies over JSON_BODY_MAX_BYTES a node may have read at the same time. */
export const LARGE_BODIES_PER_NODE = 2;

function largeBodies(): Map<string, number> {
  const g = globalThis as typeof globalThis & { __aetheraLargeBodies?: Map<string, number> };
  return (g.__aetheraLargeBodies ??= new Map());
}

/**
 * A place for one large body of this node and kind (answers, stream data,
 * pieces of a transfer),
 * or null when it already has LARGE_BODIES_PER_NODE of that kind being
 * read. Call the returned function once read.
 */
export function takeLargeBodySlot(
  nodeId: string,
  kind: "answer" | "stream" | "bulk" = "answer",
): (() => void) | null {
  const table = largeBodies();
  const key = `${kind}:${nodeId}`;
  const now = table.get(key) ?? 0;
  if (now >= LARGE_BODIES_PER_NODE) return null;
  table.set(key, now + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (table.get(key) ?? 1) - 1;
    if (left > 0) table.set(key, left);
    else table.delete(key);
  };
}

/** Whether a body may be larger than JSON_BODY_MAX_BYTES, by its Content-Length (none: it may). */
export function mayBeLarge(req: Request): boolean {
  const declared = req.headers.get("content-length");
  return declared === null || Number(declared) > JSON_BODY_MAX_BYTES;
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
 * for rate limits only. A proxy that passes the header on as the client sent
 * it, or no proxy, lets a caller name any address: its own calls then land
 * in another window, also in someone else's. So an address window must never
 * be what refuses a call that would hold (see `noteFailedOpening`).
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
   * only attempts that fail count, per address and over all callers, and only
   * failures past either are answered 429. An attempt that holds is never
   * refused by them. Nothing per node: a window that anyone may use up in a
   * node's name would keep that node out. A renewal counts as the node's
   * (perNode).
   */
  session: { failedPerAddress: 30, failedOverall: 300 },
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

/**
 * Notes a failed attempt to open a session without one (a request that is
 * not well-formed, an unknown or inactive node, a challenge or proof that
 * does not hold), per address and over all callers. True once the caller's
 * address or all callers together are past their failures this minute: the
 * failure is then answered 429. An attempt that holds is never counted, and
 * never refused by this.
 */
export function noteFailedOpening(req: Request): boolean {
  const overall = withinRate("shared", "session-failed:*", RATES.session.failedOverall, 60_000);
  const address = withinRate(
    "anonymous",
    `session-failed:${clientAddress(req)}`,
    RATES.session.failedPerAddress,
    60_000,
  );
  return !overall || !address;
}

export function limitNode(nodeId: string): void {
  if (!withinRate("nodes", nodeId, RATES.perNode, 60_000)) {
    throw new GatewayError(429, "Too many requests");
  }
}
