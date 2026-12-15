/**
 * CloudNet's REST API as root's update of CloudNet asks it, on 127.0.0.1:
 * which version answers, which static services run, and the same services
 * started again. Apart from the runner's relay (rest.ts), which takes the
 * panel's calls and gives the panel less than CloudNet answers; here the
 * answers stay on the node.
 *
 * CloudNet's REST runs on one thread and cuts a call after 30 s without an
 * answer, while its work goes on: so a call that ended without an answer
 * says nothing about what it did.
 */

const CALL_MS = 35_000;
/** The services of a cluster, whole: a running one is a few KiB. */
const ANSWER_MAX_BYTES = 16 * 1024 * 1024;
const TOKEN_MAX = 8192;
/** A path this asks: fixed text, with at most a fixed query. */
const PATH = /^\/api\/v3\/[A-Za-z0-9/]+(\?[a-z]+=[a-z]+)?$/;

export interface LocalRest {
  /** The JSON answer, or null for an empty one. Throws unless the status is a 2xx. */
  call(method: "GET" | "POST", path: string, body?: unknown, o?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
}

async function readAtMost(res: Response, max: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  if (res.body) {
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += part.length;
      if (bytes > max) throw new Error(`CloudNet answered more than ${max} bytes`);
      parts.push(part);
    }
  }
  return Buffer.concat(parts).toString("utf-8");
}

/** `baseUrl`: http://127.0.0.1:<port>, as CloudNet's config on the node names it (config.ts). */
export function localRest(o: {
  baseUrl: string;
  credentials: () => Promise<{ user: string; password: string }>;
  fetch?: typeof fetch;
}): LocalRest {
  const url = new URL(o.baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("CloudNet's REST API is reached at http://127.0.0.1 only");
  const send = async (path: string, init: RequestInit, signal: AbortSignal): Promise<unknown> => {
    const res = await (o.fetch ?? fetch)(`${url.origin}${path}`, { ...init, redirect: "manual", signal });
    const text = await readAtMost(res, ANSWER_MAX_BYTES);
    if (res.status < 200 || res.status > 299) throw new Error(`CloudNet answered ${res.status} for ${path}`);
    return text ? (JSON.parse(text) as unknown) : null;
  };
  return {
    async call(method, path, body, limits = {}) {
      if (!PATH.test(path)) throw new Error("Not a path this asks of CloudNet");
      const timeout = AbortSignal.timeout(limits.timeoutMs ?? CALL_MS);
      const signal = limits.signal ? AbortSignal.any([timeout, limits.signal]) : timeout;
      // A token for each call: CloudNet forgets them when it restarts, and these calls are few.
      const { user, password } = await o.credentials();
      const auth = (await send(
        "/api/v3/auth",
        {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ scopes: [] }),
        },
        signal,
      )) as { accessToken?: { token?: unknown } } | null;
      const token = auth?.accessToken?.token;
      if (typeof token !== "string" || token.length > TOKEN_MAX || !/^[A-Za-z0-9_.-]+$/.test(token)) {
        throw new Error("CloudNet answered the auth without a token");
      }
      return send(
        path,
        {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
        signal,
      );
    },
  };
}
