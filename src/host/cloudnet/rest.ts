import { HostError } from "../errors";
import { Gathered } from "./gathered";
import { JsonCut, TooLarge } from "./json-cut";
import { followLines, type Following } from "./live-log";
import { Turns } from "./turns";
import {
  KEPT_PROPERTIES,
  leftOutOf,
  RELAY_BODY_MAX,
  RELAY_METHODS,
  RELAY_WHOLE_MAX,
  relayBodyBytes,
  relayCallProblem,
  type RelayCheckOptions,
  type RelayPairs,
  type RestAnswer,
  type RestCall,
} from "../protocol/cloudnet";

/**
 * The REST relay of a CloudNet runner: a call the panel sent (checked by
 * parseRestCall) is made to CloudNet's REST API on 127.0.0.1 with the
 * runner's own token, and CloudNet's answer goes back as it is.
 *
 * - The token: `POST /api/v3/auth` with Basic auth (the credentials the
 *   install created, which only the runner reads) and the body
 *   `{"scopes":[]}`, which gives a token with the user's scopes. It is kept
 *   until a minute before it runs out (`expiresIn` is in milliseconds), and
 *   asked for again once when CloudNet answers a call 401.
 * - Every request: no redirect followed (a 3xx is answered as it is), 30 s
 *   at most, and no header but `authorization`, and `content-type:
 *   application/json` with a body. Nothing of the panel's reaches a header.
 * - A whole call, its token, a second try after a 401 and the answer's body
 *   included, ends within one deadline, RELAY_CALL_MAX_MS: the panel waits
 *   75 s, so nothing is sent after it was told TIMEOUT.
 * - The method and path are checked again here (relayCallProblem: the
 *   allowed pairs only), and the URL made of them must name exactly that
 *   path at CloudNet's own address.
 * - An answer of more than RELAY_BODY_MAX bytes is not read: TOO_LARGE. One
 *   with fields the panel is not given (leftOutOf) is read up to
 *   RELAY_WHOLE_MAX, and goes on without them if that is small enough: they
 *   are dropped while it comes in (json-cut.ts), as a plugin decides how much
 *   of it there is, and never held.
 * - CALLS_AT_ONCE calls at a time, so that many at once do not each hold an
 *   answer: the next is not sent before, as the kernel would hold its answer.
 *   CloudNet has one thread for them all, so none of them is later for it.
 * - Bytes instead of JSON (the files of templates) go through `bytes`, for
 *   bulk.ts alone: the paths it makes itself, the same token and address,
 *   and limits of its own.
 *
 * Fails with a HostError: CLOUDNET_UNREACHABLE when CloudNet does not
 * answer, REST_AUTH_FAILED when it takes no credentials or token, TOO_LARGE,
 * PATH_REFUSED.
 */

const TIMEOUT_MS = 30_000;
/** One relayed call, all its requests together. */
export const RELAY_CALL_MAX_MS = 60_000;
/** Calls that are under way, their answers' bodies included. */
export const CALLS_AT_ONCE = 4;
/** A token is not used in its last minute. */
const TOKEN_EARLY_MS = 60_000;
const AUTH_ANSWER_MAX_BYTES = 64 * 1024;
/** A JWT: base64url parts with dots. */
const TOKEN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const TOKEN_MAX = 8192;
/** A token that claims to last longer than a year is not taken as such. */
const TOKEN_LIFE_MAX_MS = 365 * 24 * 3600_000;
const CONTENT_TYPE_MAX = 256;

export interface RestCredentials {
  user: string;
  password: string;
}

export function unreachable(err: unknown): HostError {
  const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return new HostError(
    "CLOUDNET_UNREACHABLE",
    timedOut
      ? "CloudNet's REST API did not answer in time"
      : `CloudNet's REST API cannot be reached${typeof cause === "string" ? ` (${cause.slice(0, 32)})` : ""}: is CloudNet running?`,
  );
}

function authFailed(message: string): HostError {
  return new HostError("REST_AUTH_FAILED", message);
}

/** Hands the body of `res` to `take` as it comes, up to `max` bytes; TooLarge past that. */
async function eachPiece(res: Response, max: number, take: (piece: Uint8Array) => void): Promise<void> {
  const length = Number(res.headers.get("content-length"));
  if (Number.isFinite(length) && length > max) {
    await res.body?.cancel().catch(() => {});
    throw new TooLarge();
  }
  if (!res.body) return;
  const reader = res.body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    total += value.byteLength;
    try {
      if (total > max) throw new TooLarge();
      take(value);
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  }
}

/** The body of `res`, read up to `max` bytes; TooLarge past that. */
async function readAtMost(res: Response, max: number): Promise<string> {
  const body = new Gathered(max);
  await eachPiece(res, max, (piece) => void body.add(piece));
  return body.bytes().toString("utf-8");
}

/** What a service's plugins have it say: of any size, and nothing the runner goes by. */
const SAID: ReadonlySet<string> = new Set(["properties"]);
const NOTHING: ReadonlySet<string> = new Set();

/**
 * The answer's body as the panel is given it; TooLarge past RELAY_BODY_MAX.
 * `whole`: as the runner itself needs it, short of what a service says of
 * itself only.
 * Nothing of a body that is not JSON, where something is to be left out: it
 * cannot be looked through.
 */
async function bodyOf(res: Response, call: RestCall, whole: boolean): Promise<string> {
  const names = leftOutOf(call.method, call.path);
  if (!names) return readAtMost(res, RELAY_BODY_MAX);
  const cut = new JsonCut({ ...(whole ? { without: NOTHING, top: SAID } : { without: names, properties: KEPT_PROPERTIES }), max: RELAY_BODY_MAX });
  await eachPiece(res, RELAY_WHOLE_MAX, (piece) => cut.take(piece));
  return cut.end();
}

function contentTypeOf(res: Response): string | null {
  const type = res.headers.get("content-type");
  if (type === null || type.length > CONTENT_TYPE_MAX || /\p{C}/u.test(type)) return null;
  return type;
}

export class RestRelay {
  private readonly origin: string;
  private readonly credentials: () => Promise<RestCredentials>;
  private readonly fetcher: typeof fetch | undefined;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly callMaxMs: number;
  private readonly allowed: RelayCheckOptions;
  private readonly whole: boolean;
  private token: { value: string; until: number } | null = null;
  private asking: Promise<string> | null = null;
  private readonly turns = new Turns(CALLS_AT_ONCE);

  constructor(o: {
    /** CloudNet's REST API: http://127.0.0.1:<port>, nothing else. */
    baseUrl: string;
    credentials: () => Promise<RestCredentials>;
    fetch?: typeof fetch;
    now?: () => number;
    /** The most a request may take: longer for the runner's own calls, one of which waits for a server to stop. */
    timeoutMs?: number;
    /** The most a call may take, all its requests together. */
    callMaxMs?: number;
    /** Other pairs than RELAY_ALLOWED: the runner's own calls (backups/control.ts), never the panel's. */
    allowed?: RelayPairs;
    /**
     * Answers keep the fields a service's secrets may be in (leftOutOf): for
     * backups/control.ts alone, which has CloudNet make a service again from
     * them. What comes of it stays in the runner.
     */
    whole?: boolean;
  }) {
    const url = new URL(o.baseUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("CloudNet's REST API is reached at http://127.0.0.1 only");
    }
    this.origin = url.origin;
    this.credentials = o.credentials;
    this.fetcher = o.fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
    this.callMaxMs = o.callMaxMs ?? RELAY_CALL_MAX_MS;
    this.allowed = o.allowed ? { allowed: o.allowed } : {};
    this.whole = o.whole ?? false;
  }

  async call(c: RestCall): Promise<RestAnswer> {
    if (!(RELAY_METHODS as readonly string[]).includes(c.method)) throw new HostError("REFUSED", "Not a method the relay takes");
    const problem = relayCallProblem(c.method, c.path, this.allowed);
    if (problem) throw new HostError("PATH_REFUSED", problem);
    let body: string | undefined;
    if (c.body !== undefined) {
      if (c.method === "GET") throw new HostError("REFUSED", "A GET carries no body");
      if (relayBodyBytes(c.body) >= RELAY_BODY_MAX) {
        throw new HostError("TOO_LARGE", `The body is larger than the relay takes (${RELAY_BODY_MAX} bytes)`);
      }
      body = JSON.stringify(c.body);
    }
    const url = this.urlOf(c.path, c.query);
    const deadline = AbortSignal.timeout(this.callMaxMs);
    const turn = this.turns.take();
    try {
      await this.untilDeadline(turn, deadline);
      const res = await this.authorized(url, c.method, body, deadline, this.timeoutMs);
      try {
        return { status: res.status, contentType: contentTypeOf(res), body: await bodyOf(res, c, this.whole) };
      } catch (err) {
        if (err instanceof TooLarge) {
          throw new HostError("TOO_LARGE", `CloudNet's answer is larger than the relay takes (${RELAY_BODY_MAX} bytes)`);
        }
        throw unreachable(err);
      }
    } finally {
      // Also the turn of a call that came too late for it: it ends once it comes.
      void turn.then((end) => end());
    }
  }

  /**
   * Every line CloudNet writes to the WebSocket at `path` from now on: a
   * service's console. null where it opens none; what was opened may end at
   * any time (`Following.ended`).
   */
  async follow(path: string, onLine: (line: string) => void): Promise<Following | null> {
    const problem = relayCallProblem("GET", path, this.allowed);
    if (problem) throw new HostError("PATH_REFUSED", problem);
    const token = await this.untilDeadline(this.bearer(), AbortSignal.timeout(this.timeoutMs));
    return followLines(`${this.origin}${path}`, `Bearer ${token}`, onLine);
  }

  /**
   * A request of bulk.ts: the answer as it comes, its body unread, whatever
   * its status. `signal` ends all of it, the body included; nothing else
   * limits how long it takes.
   */
  async bytes(o: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    query: Record<string, string>;
    body?: Uint8Array<ArrayBuffer>;
    signal: AbortSignal;
  }): Promise<Response> {
    return this.authorized(this.urlOf(o.path, o.query), o.method, o.body, o.signal, null);
  }

  /** The address of a call: at CloudNet's own, and exactly that path. */
  private urlOf(path: string, query: Record<string, string>): string {
    const search = new URLSearchParams(query).toString();
    const url = `${this.origin}${path}${search ? `?${search}` : ""}`;
    const parsed = new URL(url);
    if (parsed.origin !== this.origin || parsed.pathname !== path) throw new HostError("PATH_REFUSED", "The path does not stay a path");
    return url;
  }

  /** A request with the runner's token, and once more with a new one where CloudNet does not take it. */
  private async authorized(
    url: string,
    method: string,
    body: string | Uint8Array<ArrayBuffer> | undefined,
    deadline: AbortSignal,
    timeoutMs: number | null,
  ): Promise<Response> {
    const token = await this.untilDeadline(this.bearer(), deadline);
    let res = await this.send(url, method, `Bearer ${token}`, body, deadline, timeoutMs);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      this.forget(token);
      res = await this.send(url, method, `Bearer ${await this.untilDeadline(this.bearer(), deadline)}`, body, deadline, timeoutMs);
      if (res.status === 401) {
        await res.body?.cancel().catch(() => {});
        throw authFailed("CloudNet's REST API refused the runner's token twice");
      }
    }
    return res;
  }

  /** `p`, unless the call's deadline comes first: then CLOUDNET_UNREACHABLE (a token asked for goes on, for the next call). */
  private untilDeadline<T>(p: Promise<T>, deadline: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const late = () => reject(unreachable(deadline.reason));
      if (deadline.aborted) late();
      deadline.addEventListener("abort", late, { once: true });
      p.then(
        (value) => {
          deadline.removeEventListener("abort", late);
          resolve(value);
        },
        (err: unknown) => {
          deadline.removeEventListener("abort", late);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  /**
   * A request to CloudNet: no redirect followed, a time limit (`timeoutMs`,
   * or none but the deadline), and only the headers given here.
   */
  private async send(
    url: string,
    method: string,
    authorization: string,
    body?: string | Uint8Array<ArrayBuffer>,
    deadline?: AbortSignal,
    timeoutMs: number | null = this.timeoutMs,
  ): Promise<Response> {
    const headers: Record<string, string> = { authorization };
    if (typeof body === "string") headers["content-type"] = "application/json";
    else if (body !== undefined) headers["content-type"] = "application/octet-stream";
    // As they are: a file compressed on the way would be unpacked here, past every limit.
    if (timeoutMs === null) headers["accept-encoding"] = "identity";
    const limits = [deadline, timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs)].filter((s) => s !== undefined);
    try {
      return await (this.fetcher ?? fetch)(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
        signal: AbortSignal.any(limits),
      });
    } catch (err) {
      throw unreachable(err);
    }
  }

  /** The token, kept or new; one request for a new one at a time. */
  private async bearer(): Promise<string> {
    if (this.token && this.now() < this.token.until) return this.token.value;
    this.asking ??= this.authenticate().finally(() => {
      this.asking = null;
    });
    return this.asking;
  }

  /** A token CloudNet refused is not used again (unless another call has got a new one meanwhile). */
  private forget(token: string): void {
    if (this.token?.value === token) this.token = null;
  }

  private async authenticate(): Promise<string> {
    let credentials: RestCredentials;
    try {
      credentials = await this.credentials();
    } catch (err) {
      throw authFailed(`The REST credentials cannot be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    const asked = this.now();
    const basic = `Basic ${Buffer.from(`${credentials.user}:${credentials.password}`).toString("base64")}`;
    const res = await this.send(`${this.origin}/api/v3/auth`, "POST", basic, JSON.stringify({ scopes: [] }));
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw authFailed(`CloudNet's REST API did not take the runner's credentials (HTTP ${res.status})`);
    }
    let text: string;
    try {
      text = await readAtMost(res, AUTH_ANSWER_MAX_BYTES);
    } catch (err) {
      if (err instanceof TooLarge) throw authFailed("CloudNet's answer to the auth is larger than a token");
      throw unreachable(err);
    }
    let access: { token?: unknown; expiresIn?: unknown } | undefined;
    try {
      access = (JSON.parse(text) as { accessToken?: { token?: unknown; expiresIn?: unknown } } | null)?.accessToken;
    } catch {
      access = undefined;
    }
    const value = access?.token;
    const expiresIn = access?.expiresIn;
    if (
      typeof value !== "string" ||
      value.length > TOKEN_MAX ||
      !TOKEN.test(value) ||
      typeof expiresIn !== "number" ||
      !Number.isSafeInteger(expiresIn) ||
      expiresIn < 1 ||
      expiresIn > TOKEN_LIFE_MAX_MS
    ) {
      throw authFailed("CloudNet's REST API answered the auth without a token");
    }
    this.token = { value, until: asked + expiresIn - TOKEN_EARLY_MS };
    return value;
  }
}
