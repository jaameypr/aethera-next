import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { HostError } from "@/host/errors";
import { RELAY_BODY_MAX, type RelayMethod, type RelayPairs, type RestCall } from "@/host/protocol/cloudnet";
import { CALLS_AT_ONCE, RELAY_CALL_MAX_MS, RestRelay } from "@/host/cloudnet/rest";

// The relay against a stand-in for CloudNet's REST API on 127.0.0.1: it
// gets a token with Basic auth, keeps it until a minute before it runs
// out, tries again once on a 401, sends nothing but the call and its own
// authorization, follows no redirect and reads no answer over 1 MiB.

const USER = "aethera";
const PASSWORD = "s3cret-Passw0rd";
const BASIC = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;
const EXPIRES_IN = 43_199_981;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let base: string;
let seen: Seen[];
let tokens: number;
/** What the stand-in does with a call that is not the auth: the default answers 200 with the token it was sent. */
let answer: (req: Seen, res: http.ServerResponse) => void;
/** What it does with the auth. */
let auth: (req: Seen, res: http.ServerResponse) => void;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const issueToken = (req: Seen, res: http.ServerResponse) => {
  if (req.headers.authorization !== BASIC) return json(res, 401, { title: "Unauthorized" });
  tokens++;
  json(res, 200, {
    accessToken: { token: `tok-${tokens}`, expiresIn: EXPIRES_IN, scopes: ["global:admin"] },
    refreshToken: { token: `ref-${tokens}`, expiresIn: 259_199_989 },
  });
};

beforeEach(async () => {
  seen = [];
  tokens = 0;
  auth = issueToken;
  answer = (req, res) => json(res, 200, { node: "Node-1", sawToken: req.headers.authorization });
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const one: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf-8") };
      seen.push(one);
      if (one.url === "/api/v3/auth") return auth(one, res);
      answer(one, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** For the rules of a body: pairs RELAY_ALLOWED does not have (#57 will). */
const WITH_BODIES: RelayPairs = [
  ["GET", /^\/api\/v3\/node$/],
  ["POST", /^\/api\/v3\/node$/],
  ["PUT", /^\/api\/v3\/service\/[^/]+$/],
  ["DELETE", /^\/api\/v3\/service\/[^/]+$/],
];

function relay(
  options: {
    now?: () => number;
    timeoutMs?: number;
    credentials?: () => Promise<{ user: string; password: string }>;
    allowed?: RelayPairs;
  } = {},
) {
  return new RestRelay({
    baseUrl: base,
    credentials: options.credentials ?? (async () => ({ user: USER, password: PASSWORD })),
    ...(options.now ? { now: options.now } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.allowed ? { allowed: options.allowed } : {}),
  });
}

const GET_NODE: RestCall = { method: "GET", path: "/api/v3/node", query: {} };

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(HostError);
    return (err as HostError).code;
  }
  throw new Error("Not refused");
}

describe("the node console through the relay (#57)", () => {
  it("sends a command as its one JSON body to the node's command path", async () => {
    answer = (_req, res) => json(res, 200, { lines: ["| Name |"] });
    const given = await relay().call({ method: "POST", path: "/api/v3/cluster/Node-1/command", query: {}, body: { command: "tasks list" } });
    expect(given.status).toBe(200);
    expect(JSON.parse(given.body)).toEqual({ lines: ["| Name |"] });
    const sent = seen.filter((r) => r.url !== "/api/v3/auth");
    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual([
      ["POST", "/api/v3/cluster/Node-1/command", '{"command":"tasks list"}'],
    ]);
  });

  it("asks for the log lines in the format it was given", async () => {
    await relay().call({ method: "GET", path: "/api/v3/node/logLines", query: { format: "ansi" } });
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/v3/node/logLines?format=ansi", body: "" });
  });

  it("reaches CloudNet at its own address with the pairs as shipped", async () => {
    const asked: [string, unknown][] = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      asked.push([String(url), init?.body]);
      const body = String(url).endsWith("/auth") ? { accessToken: { token: "tok", expiresIn: EXPIRES_IN } } : { lines: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const shipped = new RestRelay({
      baseUrl: "http://127.0.0.1:2812",
      credentials: async () => ({ user: USER, password: PASSWORD }),
      fetch: fetcher,
    });
    await shipped.call({ method: "POST", path: "/api/v3/cluster/Node-1/command", query: {}, body: { command: "tasks list" } });
    expect(asked.at(-1)).toEqual(["http://127.0.0.1:2812/api/v3/cluster/Node-1/command", '{"command":"tasks list"}']);
  });
});

describe("the REST relay's token", () => {
  it("is asked for with Basic auth and the scopes body, then sent as a bearer token", async () => {
    const answered = await relay().call(GET_NODE);
    expect(answered).toEqual({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ node: "Node-1", sawToken: "Bearer tok-1" }),
    });
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/v3/auth", body: '{"scopes":[]}' });
    expect(seen[0].headers.authorization).toBe(BASIC);
    expect(seen[0].headers["content-type"]).toBe("application/json");
    expect(seen[1]).toMatchObject({ method: "GET", url: "/api/v3/node", body: "" });
  });

  it("is used again by a second call, and by calls at the same time", async () => {
    const r = relay();
    await r.call(GET_NODE);
    await r.call(GET_NODE);
    await Promise.all([r.call(GET_NODE), r.call(GET_NODE), r.call(GET_NODE)]);
    expect(seen.filter((one) => one.url === "/api/v3/auth")).toHaveLength(1);
    expect(tokens).toBe(1);

    const fresh = relay();
    await Promise.all([fresh.call(GET_NODE), fresh.call(GET_NODE)]);
    expect(tokens).toBe(2);
  });

  it("is kept until a minute before it runs out (expiresIn is in milliseconds)", async () => {
    let clock = 1_000_000;
    const r = relay({ now: () => clock });
    await r.call(GET_NODE);
    clock += EXPIRES_IN - 60_000 - 1;
    await r.call(GET_NODE);
    expect(tokens).toBe(1);
    clock += 1;
    await r.call(GET_NODE);
    expect(tokens).toBe(2);
  });

  it("is asked for again once on a 401, and a second 401 gives REST_AUTH_FAILED", async () => {
    let refuseNext = 1;
    answer = (req, res) => {
      if (refuseNext > 0) {
        refuseNext--;
        return json(res, 401, { title: "Unauthorized" });
      }
      json(res, 200, { sawToken: req.headers.authorization });
    };
    const r = relay();
    expect(JSON.parse((await r.call(GET_NODE)).body)).toEqual({ sawToken: "Bearer tok-2" });
    expect(tokens).toBe(2);

    answer = (_req, res) => json(res, 401, { title: "Unauthorized" });
    seen = [];
    expect(await refusal(r.call(GET_NODE))).toBe("REST_AUTH_FAILED");
    expect(seen.map((one) => one.url)).toEqual(["/api/v3/node", "/api/v3/auth", "/api/v3/node"]);
  });

  it("gives REST_AUTH_FAILED when CloudNet does not take the credentials, or answers no token", async () => {
    expect(await refusal(relay({ credentials: async () => ({ user: USER, password: "wrong-password" }) }).call(GET_NODE))).toBe(
      "REST_AUTH_FAILED",
    );
    expect(seen.map((one) => one.url)).toEqual(["/api/v3/auth"]);
    for (const body of [{}, { accessToken: { token: 1, expiresIn: 5 } }, { accessToken: { token: "a b", expiresIn: 5 } }, { accessToken: { token: "t", expiresIn: -1 } }]) {
      auth = (_req, res) => json(res, 200, body);
      expect(await refusal(relay().call(GET_NODE)), JSON.stringify(body)).toBe("REST_AUTH_FAILED");
    }
    auth = (_req, res) => {
      res.writeHead(302, { location: "/api/v3/elsewhere" });
      res.end();
    };
    expect(await refusal(relay().call(GET_NODE))).toBe("REST_AUTH_FAILED");
    expect(seen.some((one) => one.url === "/api/v3/elsewhere")).toBe(false);
  });

  it("gives REST_AUTH_FAILED, and asks nothing, when the credentials cannot be read", async () => {
    const r = relay({ credentials: async () => Promise.reject(new Error("cloudnet-rest.json is not 0600")) });
    expect(await refusal(r.call(GET_NODE))).toBe("REST_AUTH_FAILED");
    expect(seen).toEqual([]);
  });
});

describe("a relayed call", () => {
  it("is returned as is when CloudNet redirects, and the location is never fetched", async () => {
    answer = (req, res) => {
      if (req.url !== "/api/v3/node") return json(res, 200, { followed: true });
      res.writeHead(302, { location: `${base}/api/v3/followed`, "content-type": "text/plain" });
      res.end("moved");
    };
    expect(await relay().call(GET_NODE)).toEqual({ status: 302, contentType: "text/plain", body: "moved" });
    expect(seen.map((one) => one.url)).toEqual(["/api/v3/auth", "/api/v3/node"]);
  });

  it("passes CloudNet's own errors through as they are", async () => {
    answer = (_req, res) => json(res, 403, { title: "Auth Required Scope Missing" });
    expect(await relay().call(GET_NODE)).toMatchObject({ status: 403, body: JSON.stringify({ title: "Auth Required Scope Missing" }) });
  });

  it("reads an answer of 1 MiB, and gives TOO_LARGE for one of 2 MiB", async () => {
    answer = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(RELAY_BODY_MAX));
    };
    expect((await relay().call(GET_NODE)).body).toHaveLength(RELAY_BODY_MAX);
    answer = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(2 * RELAY_BODY_MAX));
    };
    expect(await refusal(relay().call(GET_NODE))).toBe("TOO_LARGE");
    // Without a length: read until there is too much.
    answer = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "transfer-encoding": "chunked" });
      for (let i = 0; i < 4; i++) res.write("x".repeat(RELAY_BODY_MAX / 2));
      res.end();
    };
    expect(await refusal(relay().call(GET_NODE))).toBe("TOO_LARGE");
  });

  it("takes what the panel is not given out of the answers of #58, however deep it is", async () => {
    const secret = "s3cret";
    const process = { environmentVariables: { DB_PASSWORD: secret }, jvmOptions: [`-Dp=${secret}`], processParameters: [secret], environment: "VELOCITY" };
    const said: Record<string, unknown> = {
      "/api/v3/service": { services: [{ configuration: { port: 1, processConfig: process, includes: [{ url: secret }], deployments: [secret] }, processSnapshot: { pid: 7, threads: [secret] } }] },
      "/api/v3/task": { tasks: [{ name: "Lobby", processConfiguration: process, includes: [secret], deployments: [secret] }] },
      "/api/v3/cluster": { nodes: [{ local: true, nodeInfoSnapshot: { drain: false, processSnapshot: { threads: [secret] } } }] },
      "/api/v3/player/online": {
        onlinePlayers: [{ name: "Steve", networkPlayerProxyInfo: { uniqueId: "u", address: { host: secret }, listener: secret, xBoxId: secret }, lastNetworkPlayerProxyInfo: { address: secret }, onlineProperties: { x: secret } }],
      },
    };
    answer = (req, res) => json(res, 200, said[req.url]);
    const got: Record<string, unknown> = {};
    for (const path of Object.keys(said)) {
      const { body } = await relay().call({ method: "GET", path, query: {} });
      expect(body, path).not.toContain(secret);
      got[path] = JSON.parse(body);
    }
    expect(got).toEqual({
      "/api/v3/service": { services: [{ configuration: { port: 1, processConfig: { environment: "VELOCITY" } }, processSnapshot: { pid: 7 } }] },
      "/api/v3/task": { tasks: [{ name: "Lobby", processConfiguration: { environment: "VELOCITY" } }] },
      "/api/v3/cluster": { nodes: [{ local: true, nodeInfoSnapshot: { drain: false, processSnapshot: {} } }] },
      "/api/v3/player/online": { onlinePlayers: [{ name: "Steve", networkPlayerProxyInfo: { uniqueId: "u" } }] },
    });
  });

  it("measures such an answer without what it takes out, and gives none it cannot look through", async () => {
    const services: RestCall = { method: "GET", path: "/api/v3/service", query: {} };
    const threads = Array.from({ length: 3 }, () => "t".repeat(RELAY_BODY_MAX / 2));
    answer = (_req, res) => json(res, 200, { services: [{ processSnapshot: { threads } }] });
    expect((await relay().call(services)).body).toBe('{"services":[{"processSnapshot":{}}]}');
    answer = (_req, res) => json(res, 200, { services: [{ name: "x".repeat(RELAY_BODY_MAX) }] });
    expect(await refusal(relay().call(services))).toBe("TOO_LARGE");
    answer = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end('environmentVariables: "s3cret"');
    };
    expect((await relay().call(services)).body).toBe("");
  });

  it("goes through what a plugin says of its service, however much and deep, and keeps the rest of the answer", async () => {
    // Parsed whole, it is more than the memory the runner's unit has.
    const deep = `${"[".repeat(6_000_000)}${"]".repeat(6_000_000)}`;
    answer = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"services":[{"properties":{"mine":${deep},"Online":true},"lifeCycle":"RUNNING"}]}`);
    };
    const { body } = await relay().call({ method: "GET", path: "/api/v3/service", query: {} });
    expect(body).toBe('{"services":[{"properties":{"Online":true},"lifeCycle":"RUNNING"}]}');
  });

  it("has no more than CALLS_AT_ONCE calls under way, their answers included, and sends none that waited too long", async () => {
    const answers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/auth")) return new Response(JSON.stringify({ accessToken: { token: "tok", expiresIn: EXPIRES_IN } }));
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => void answers.push(controller) }), { status: 200 });
    }) as typeof fetch;
    const r = new RestRelay({ baseUrl: base, credentials: async () => ({ user: USER, password: PASSWORD }), fetch: fetcher, callMaxMs: 1500 });
    const call = () => r.call({ method: "GET", path: "/api/v3/node", query: {} }).then((a) => a.body, (err: HostError) => err.code);
    const answer = (n: number) => {
      answers[n].enqueue(Buffer.from(`{"n":${n}}`));
      answers[n].close();
    };

    const first = Array.from({ length: CALLS_AT_ONCE + 1 }, call);
    await vi.waitFor(() => expect(answers).toHaveLength(CALLS_AT_ONCE));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Not sent: the kernel would hold its answer meanwhile.
    expect(answers).toHaveLength(CALLS_AT_ONCE);
    answers[0].error(new Error("gone"));
    await vi.waitFor(() => expect(answers).toHaveLength(CALLS_AT_ONCE + 1));

    // One more, whose turn comes after its time.
    expect(await call()).toBe("CLOUDNET_UNREACHABLE");
    for (let n = 1; n <= CALLS_AT_ONCE; n++) answer(n);
    expect(await Promise.all(first)).toEqual(["CLOUDNET_UNREACHABLE", ...Array.from({ length: CALLS_AT_ONCE }, (_, i) => `{"n":${i + 1}}`)]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answers).toHaveLength(CALLS_AT_ONCE + 1);

    // And every turn is given back.
    const later = Array.from({ length: CALLS_AT_ONCE }, call);
    await vi.waitFor(() => expect(answers).toHaveLength(2 * CALLS_AT_ONCE + 1));
    for (let n = CALLS_AT_ONCE + 1; n < answers.length; n++) answer(n);
    expect(await Promise.all(later)).toHaveLength(CALLS_AT_ONCE);
  });

  it("gives TOO_LARGE for a body of 1 MiB or more, and sends nothing of it", async () => {
    const r = relay({ allowed: WITH_BODIES });
    expect(await refusal(r.call({ method: "POST", path: "/api/v3/node", query: {}, body: "x".repeat(RELAY_BODY_MAX) }))).toBe(
      "TOO_LARGE",
    );
    expect(seen.filter((one) => one.url !== "/api/v3/auth")).toEqual([]);
  });

  it("gives PATH_REFUSED for a path the relay does not take, and asks nothing", async () => {
    for (const p of ["/api/v3/auth", "/api/v3/user/x", "/api/v3/module/cloudnet-rest/config", "/api/v3/../auth", "/api/v2/node"]) {
      expect(await refusal(relay().call({ method: "GET", path: p, query: {} })), p).toBe("PATH_REFUSED");
    }
    expect(seen).toEqual([]);
  });

  it("makes no call but the pairs it allows, and asks nothing for another: not even a token", async () => {
    const refused: [RelayMethod, string][] = [
      ["GET", "/api/v3/database/cloudnet_rest_users/keys"],
      ["POST", "/api/v3/database/cloudnet_rest_users/clear"],
      ["GET", "/api/v3/cluster/Node-1/command"],
      ["POST", "/api/v3/node/logLines"],
      ["PUT", "/api/v3/node/config"],
      ["POST", "/api/v3/module/evil/load"],
      ["POST", "/api/v3/serviceVersion/load"],
      ["DELETE", "/api/v3/cluster/Node-2"],
      ["DELETE", "/api/v3/node"],
      ["POST", "/api/v3/node/ping"],
    ];
    for (const [method, path] of refused) {
      expect(await refusal(relay().call({ method, path, query: {} })), `${method} ${path}`).toBe("PATH_REFUSED");
    }
    expect(seen).toEqual([]);
    const r = relay();
    expect((await r.call(GET_NODE)).status).toBe(200);
    expect((await r.call({ method: "GET", path: "/api/v3/node/ping", query: {} })).status).toBe(200);
    expect(seen.map((one) => `${one.method} ${one.url}`)).toEqual(["POST /api/v3/auth", "GET /api/v3/node", "GET /api/v3/node/ping"]);
  });

  it("gives CLOUDNET_UNREACHABLE when nothing listens", async () => {
    const r = relay();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await refusal(r.call(GET_NODE))).toBe("CLOUDNET_UNREACHABLE");
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  it("gives CLOUDNET_UNREACHABLE when CloudNet does not answer in time", async () => {
    answer = () => {
      // never answers
    };
    expect(await refusal(relay({ timeoutMs: 300 }).call(GET_NODE))).toBe("CLOUDNET_UNREACHABLE");
  });

  it("ends a whole call within one deadline, its token and a second try included: nothing is sent after it", async () => {
    expect(RELAY_CALL_MAX_MS).toBe(60_000);
    // A slow CloudNet: each request takes 120 ms, and the first call is answered 401.
    const sent: string[] = [];
    let calls = 0;
    const slow: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      sent.push(`${init?.method} ${url.pathname}`);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (url.pathname === "/api/v3/auth") {
            resolve(Response.json({ accessToken: { token: `tok-${sent.length}`, expiresIn: 3600_000 } }));
          } else {
            resolve(new Response("{}", { status: ++calls === 1 ? 401 : 200 }));
          }
        }, 120);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      });
    };
    const r = new RestRelay({ baseUrl: base, credentials: async () => ({ user: USER, password: PASSWORD }), fetch: slow, timeoutMs: 5000, callMaxMs: 300 });
    const started = Date.now();
    const err = await r.call(GET_NODE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostError);
    expect(err).toMatchObject({ code: "CLOUDNET_UNREACHABLE", message: expect.stringMatching(/in time/) });
    expect(Date.now() - started).toBeLessThan(450);
    // The second token comes in later (for the next call); the call itself is not sent again.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sent).toEqual(["POST /api/v3/auth", "GET /api/v3/node", "POST /api/v3/auth"]);
  });

  it("carries no header but its authorization and a JSON content type, besides fetch's own", async () => {
    const r = relay({ allowed: WITH_BODIES });
    await r.call(GET_NODE);
    await r.call({ method: "PUT", path: "/api/v3/service/Lobby-1", query: {}, body: { a: 1 } });
    await r.call({ method: "DELETE", path: "/api/v3/service/Lobby-1", query: {} });
    const FETCH_OWN = new Set(["host", "connection", "accept", "accept-language", "sec-fetch-mode", "user-agent", "accept-encoding", "content-length"]);
    for (const one of seen) {
      const own = Object.keys(one.headers).filter((name) => !FETCH_OWN.has(name));
      const allowed = one.body ? ["authorization", "content-type"] : ["authorization"];
      expect(own.sort(), `${one.method} ${one.url}`).toEqual(allowed);
    }
    expect(seen[2]).toMatchObject({ method: "PUT", body: '{"a":1}' });
    expect(seen[2].headers["content-type"]).toBe("application/json");
    expect(seen[3]).toMatchObject({ method: "DELETE", body: "" });
  });

  it("encodes the query with URLSearchParams", async () => {
    await relay().call({ method: "GET", path: "/api/v3/node", query: { a: "x y", "b.c": "1&2=3", d: "ä/#?" } });
    expect(seen[1].url).toBe(`/api/v3/node?${new URLSearchParams({ a: "x y", "b.c": "1&2=3", d: "ä/#?" }).toString()}`);
    expect(seen[1].url).toBe("/api/v3/node?a=x+y&b.c=1%262%3D3&d=%C3%A4%2F%23%3F");
  });
});
