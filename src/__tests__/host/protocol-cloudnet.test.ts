import { describe, it, expect } from "vitest";
import { HostError } from "@/host/errors";
import { ProtocolError } from "@/host/protocol/check";
import {
  CLOUDNET_NODE_PORT,
  CLOUDNET_REST_PORT,
  OPEN_PORTS_MAX,
  PORT_MIN,
  PROXY_PORT_DEFAULT,
  RELAY_BODY_MAX,
  RELAY_METHODS,
  RELAY_PATH_MAX,
  RELAY_QUERY_MAX,
  WIREGUARD_PORT,
  parseHostMetrics,
  parsePortList,
  parsePortSpec,
  parseRestAnswer,
  parseRestCall,
  parseRestartAnswer,
  RELAY_ALLOWED,
  relayCallProblem,
  relayPathProblem,
  type RelayPairs,
} from "@/host/protocol/cloudnet";

// What the panel may ask of a CloudNet runner, and what it answers: checked
// on both sides. The relay makes only the (method, path) pairs it allows,
// GET /api/v3/node and /node/ping for #56, and refuses every other call;
// ports are plain integers of tcp or udp.

/** For the rules of a body and of the path's form: pairs RELAY_ALLOWED does not have. */
const WITH_BODIES: RelayPairs = [
  ["GET", /^\/api\/v3\/node$/],
  ["PUT", /^\/api\/v3\/node$/],
  ["POST", /^\/api\/v3\/service\/[^/]+\/command$/],
  ["GET", /^\/api\/v3\/a+$/],
];

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("Nothing was thrown");
}

describe("the numbers both sides keep to", () => {
  it("are these", () => {
    expect([...RELAY_METHODS]).toEqual(["GET", "POST", "PUT", "PATCH", "DELETE"]);
    expect(RELAY_BODY_MAX).toBe(1_048_576);
    expect(RELAY_PATH_MAX).toBe(2048);
    expect(RELAY_QUERY_MAX).toBe(32);
    expect(CLOUDNET_NODE_PORT).toBe(1410);
    expect(CLOUDNET_REST_PORT).toBe(2812);
    expect(WIREGUARD_PORT).toBe(51820);
    expect(PROXY_PORT_DEFAULT).toBe(25565);
    expect(OPEN_PORTS_MAX).toBe(64);
    expect(PORT_MIN).toBe(1024);
  });
});

describe("a call the relay makes", () => {
  it("is one of exactly two pairs for #56: GET /api/v3/node and GET /api/v3/node/ping", () => {
    expect(RELAY_ALLOWED.map(([method, pattern]) => [method, pattern.source])).toEqual([
      ["GET", "^\\/api\\/v3\\/node$"],
      ["GET", "^\\/api\\/v3\\/node\\/ping$"],
    ]);
    expect(relayCallProblem("GET", "/api/v3/node")).toBeNull();
    expect(relayCallProblem("GET", "/api/v3/node/ping")).toBeNull();
    expect(parseRestCall({ method: "GET", path: "/api/v3/node/ping", query: {} })).toEqual({
      method: "GET",
      path: "/api/v3/node/ping",
      query: {},
    });
  });

  // module-rest 0.5.1: each hands out or changes credentials, loads code, or reaches out.
  it.each([
    ["GET", "/api/v3/auth"], ["POST", "/api/v3/auth"], ["POST", "/api/v3/auth/refresh"],
    ["GET", "/api/v3/user"], ["GET", "/api/v3/user/abc"], ["POST", "/api/v3/user"], ["DELETE", "/api/v3/user/abc"],
    ["GET", "/api/v3/module/cloudnet-rest/config"], ["POST", "/api/v3/module/CloudNet-Rest/unload"],
    ["GET", "/api/v3/database"], ["GET", "/api/v3/database/cloudnet_rest_users/keys"],
    ["GET", "/api/v3/database/cloudnet_rest_users/get"], ["POST", "/api/v3/database/cloudnet_rest_users"],
    ["POST", "/api/v3/database/cloudnet_rest_users/clear"], ["DELETE", "/api/v3/database/cloudnet_rest_users"],
    ["POST", "/api/v3/module/evil/load"], ["POST", "/api/v3/module/reload"], ["DELETE", "/api/v3/module/x/uninstall"],
    ["PUT", "/api/v3/module/x/config"], ["PUT", "/api/v3/node/config"], ["GET", "/api/v3/node/config"],
    ["POST", "/api/v3/node/reload"], ["POST", "/api/v3/cluster"], ["PUT", "/api/v3/cluster"],
    ["DELETE", "/api/v3/cluster/Node-2"], ["POST", "/api/v3/cluster/Node-1/command"],
    ["POST", "/api/v3/serviceVersion/load"], ["POST", "/api/v3/serviceVersion/install"],
    ["GET", "/api/v3/service"], ["POST", "/api/v3/service/Lobby-1/start"], ["GET", "/api/v3/node/liveConsole"],
    ["GET", "/api/v3/node/logLines"], ["GET", "/api/v3/Node"], ["GET", "/api/v3/node/ping/x"],
  ])("refuses %s %s, PATH_REFUSED", (method, path) => {
    expect(relayCallProblem(method, path)).not.toBeNull();
    const thrown = thrownBy(() => parseRestCall({ method, path, query: {} }));
    expect(thrown).toBeInstanceOf(HostError);
    expect((thrown as HostError).code).toBe("PATH_REFUSED");
  });

  it.each([
    ["DELETE", "/api/v3/node"], ["POST", "/api/v3/node"], ["PUT", "/api/v3/node"], ["PATCH", "/api/v3/node/ping"],
  ])("refuses an allowed path with another method: %s %s", (method, path) => {
    expect(relayPathProblem(path)).toBeNull();
    expect(relayCallProblem(method, path)).toMatch(new RegExp(method));
    expect((thrownBy(() => parseRestCall({ method, path, query: {} })) as HostError).code).toBe("PATH_REFUSED");
  });
});

describe("a path the relay takes", () => {
  it.each(["/api/v3/node", "/api/v3/node/ping"])("lets %s through", (p) => expect(relayPathProblem(p)).toBeNull());

  it.each([
    "/api/v3/service/Lobby-1/logLines", "/api/v3/template/local/Proxy/default",
    "/api/v2/node", "/api/v3", "/api/v3/", "/api/v3//node", "/api/v3/../auth", "/api/v3/./node",
    "/api/v3/%2e%2e/auth", "/api/v3/a%2Fb", "/api/v3\\user", "/api/v3/node?x=1", "/api/v3/node#x",
    "/api/v3/auth", "/api/v3/auth/refresh", "/API/V3/Auth", "/api/v3/user", "/api/v3/User/abc",
    "/api/v3/module/cloudnet-rest/config", "/api/v3/module/CloudNet-Rest/config", "/api/v3/x y",
    "/api/v3/" + "a".repeat(2048),
  ])("refuses %s", (p) => expect(relayPathProblem(p)).not.toBeNull());

  it.each([
    "/api/v3/AUTH", "/api/v3/Auth/x", "/api/v3/authorize", "/api/v3/users", "/api/v3/USER",
    "/api/v3/module/cloudnet-rest", "/api/v3/module/CLOUDNET-REST/unload", "/api/v3/Module/cloudnet-rest/x",
    "http://127.0.0.1:2812/api/v3/node", "//evil/api/v3/node", "/api/v3/node/", "/api/v3/no\u0000de",
    "/api/v3/nöde", "/api/v3/node\n", " /api/v3/node", "/api/v3/node/..", "/api/v3/node/.",
  ])("refuses %s too", (p) => expect(relayPathProblem(p)).not.toBeNull());

  it("takes a path of exactly the most characters, and refuses one longer", () => {
    const longest = "/api/v3/" + "a".repeat(RELAY_PATH_MAX - "/api/v3/".length);
    expect(longest).toHaveLength(RELAY_PATH_MAX);
    expect(relayPathProblem(longest, { allowed: WITH_BODIES })).toBeNull();
    expect(relayPathProblem(longest + "a", { allowed: WITH_BODIES })).not.toBeNull();
    expect(relayPathProblem(longest)).not.toBeNull();
  });

  it("checks the path's form before the pairs: no pair lets a dot segment or an escape through", () => {
    const loose: RelayPairs = [["GET", /^\/api\/v3\/.*$/]];
    for (const p of ["/api/v3/node/../auth", "/api/v3/%2e%2e/auth", "/api/v3/./node", "/api/v3/node?x=1", "/api/v3\\user"]) {
      expect(relayCallProblem("GET", p, { allowed: loose }), p).not.toBeNull();
    }
  });

  it("refuses what is not a text", () => {
    for (const p of [null, undefined, 1, ["/api/v3/node"], {}]) expect(relayPathProblem(p as never)).not.toBeNull();
  });
});

describe("a call to relay", () => {
  it("takes a method, a path, a query and maybe a body, and nothing else", () => {
    expect(parseRestCall({ method: "GET", path: "/api/v3/node", query: {} })).toEqual({
      method: "GET",
      path: "/api/v3/node",
      query: {},
    });
    expect(
      parseRestCall(
        { method: "POST", path: "/api/v3/service/Lobby-1/command", query: { a: "1" }, body: { line: "say hi" } },
        { allowed: WITH_BODIES },
      ),
    ).toEqual({ method: "POST", path: "/api/v3/service/Lobby-1/command", query: { a: "1" }, body: { line: "say hi" } });
  });

  it("refuses headers, unknown fields and a body over 1 MiB", () => {
    expect(() => parseRestCall({ method: "GET", path: "/api/v3/node", query: {}, headers: {} })).toThrow();
    expect(() => parseRestCall({ method: "PUT", path: "/api/v3/node", query: {}, body: "x".repeat(RELAY_BODY_MAX) }, { allowed: WITH_BODIES })).toThrow();
    expect(() => parseRestCall({ method: "TRACE", path: "/api/v3/node", query: {} })).toThrow();
  });

  it("takes a body just under 1 MiB as JSON, and names a larger one TOO_LARGE", () => {
    const body = "x".repeat(RELAY_BODY_MAX - 3); // with its two quotes: one byte under
    expect(parseRestCall({ method: "PUT", path: "/api/v3/node", query: {}, body }, { allowed: WITH_BODIES }).body).toBe(body);
    const thrown = thrownBy(() => parseRestCall({ method: "PUT", path: "/api/v3/node", query: {}, body: body + "x" }, { allowed: WITH_BODIES }));
    expect(thrown).toBeInstanceOf(HostError);
    expect((thrown as HostError).code).toBe("TOO_LARGE");
  });

  it("names a refused path PATH_REFUSED, and a malformed call a protocol error", () => {
    const thrown = thrownBy(() => parseRestCall({ method: "GET", path: "/api/v3/auth", query: {} }));
    expect(thrown).toBeInstanceOf(HostError);
    expect((thrown as HostError).code).toBe("PATH_REFUSED");
    expect(() => parseRestCall({ method: "GET", path: "/api/v3/node" })).toThrow(ProtocolError);
    expect(() => parseRestCall(null)).toThrow(ProtocolError);
  });

  it("refuses a method in any other spelling, a GET with a body, and a query that is not a plain map", () => {
    for (const method of ["get", "HEAD", "OPTIONS", "CONNECT", "", 1]) {
      expect(() => parseRestCall({ method, path: "/api/v3/node", query: {} }), String(method)).toThrow();
    }
    expect(() => parseRestCall({ method: "GET", path: "/api/v3/node", query: {}, body: {} })).toThrow();
    for (const query of [null, [], "a=1", { a: 1 }, { a: null }, { a: ["1"] }]) {
      expect(() => parseRestCall({ method: "GET", path: "/api/v3/node", query }), JSON.stringify(query)).toThrow();
    }
  });

  it("takes query names of a plain charset, values of up to 1024 printable characters, 32 at most", () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
    expect(Object.keys(parseRestCall({ method: "GET", path: "/api/v3/node", query: many(32) }).query)).toHaveLength(32);
    expect(() => parseRestCall({ method: "GET", path: "/api/v3/node", query: many(33) })).toThrow();
    expect(parseRestCall({ method: "GET", path: "/api/v3/node", query: { "a.b_c-1": "x y/z" } }).query).toEqual({
      "a.b_c-1": "x y/z",
    });
    for (const query of [
      { "": "x" },
      { "a b": "x" },
      { "a&b": "x" },
      { ["k".repeat(65)]: "x" },
      { a: "x".repeat(1025) },
      { a: "line\nbreak" },
      { a: "nul\u0000" },
      { a: "‮swap" },
    ]) {
      expect(() => parseRestCall({ method: "GET", path: "/api/v3/node", query }), JSON.stringify(query)).toThrow();
    }
  });
});

describe("a port", () => {
  it("takes ports as integers with tcp or udp only", () => {
    expect(parsePortSpec({ port: 25570, proto: "tcp" })).toEqual({ port: 25570, proto: "tcp" });
    expect(parsePortSpec({ port: 1, proto: "udp" })).toEqual({ port: 1, proto: "udp" });
    expect(parsePortSpec({ port: 65535, proto: "udp" })).toEqual({ port: 65535, proto: "udp" });
    for (const bad of [
      { port: 0, proto: "tcp" },
      { port: 70000, proto: "tcp" },
      { port: "25570", proto: "tcp" },
      { port: 25570, proto: "sctp" },
      { port: 25570, proto: "tcp", x: 1 },
      { port: 25570.5, proto: "tcp" },
      { port: 25570, proto: "TCP" },
      { port: 25570 },
      null,
    ])
      expect(() => parsePortSpec(bad), JSON.stringify(bad)).toThrow();
  });

  it("answers the list: opened, and the fixed ones with their reason", () => {
    const list = {
      opened: [{ port: 25570, proto: "tcp" }],
      fixed: [
        { port: 22, proto: "tcp", reason: "ssh" },
        { port: 25565, proto: "tcp", reason: "proxy" },
      ],
    };
    expect(parsePortList(list)).toEqual(list);
    const ports = (n: number) => Array.from({ length: n }, (_, i) => ({ port: 30000 + i, proto: "tcp" }));
    expect(parsePortList({ opened: ports(OPEN_PORTS_MAX), fixed: [] }).opened).toHaveLength(OPEN_PORTS_MAX);
    expect(() => parsePortList({ opened: ports(OPEN_PORTS_MAX + 1), fixed: [] })).toThrow();
    expect(() => parsePortList({ ...list, fixed: [{ port: 22, proto: "tcp", reason: "other" }] })).toThrow();
    expect(() => parsePortList({ ...list, fixed: [{ port: 22, proto: "tcp" }] })).toThrow();
    expect(() => parsePortList({ ...list, opened: [{ port: 0, proto: "tcp" }] })).toThrow();
    expect(() => parsePortList({ ...list, extra: 1 })).toThrow();
  });
});

describe("the host's metrics", () => {
  const metrics = {
    cores: 4,
    load: [0.5, 0.25, 0.1],
    memory: { total: 8e9, available: 3e9 },
    disk: { total: 1e11, free: 4e10 },
    uptimeSeconds: 3600,
  };

  it("are exact fields and sane numbers", () => {
    expect(parseHostMetrics(metrics)).toEqual(metrics);
    for (const bad of [
      { ...metrics, cores: 0 },
      { ...metrics, cores: 1.5 },
      { ...metrics, load: [0.5, 0.25] },
      { ...metrics, load: [0.5, 0.25, -1] },
      { ...metrics, load: [0.5, 0.25, Number.NaN] },
      { ...metrics, memory: { total: 1, available: 2 } },
      { ...metrics, memory: { total: 1 } },
      { ...metrics, disk: { total: 1, free: 2 } },
      { ...metrics, uptimeSeconds: -1 },
      { ...metrics, extra: 1 },
    ]) {
      expect(() => parseHostMetrics(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("what the relay and a restart answer", () => {
  it("is a status, a content type and a body of at most 1 MiB", () => {
    const answer = { status: 200, contentType: "application/json", body: '{"a":1}' };
    expect(parseRestAnswer(answer)).toEqual(answer);
    expect(parseRestAnswer({ status: 302, contentType: null, body: "" })).toEqual({ status: 302, contentType: null, body: "" });
    expect(parseRestAnswer({ ...answer, body: "x".repeat(RELAY_BODY_MAX) }).body).toHaveLength(RELAY_BODY_MAX);
    for (const bad of [
      { ...answer, status: 99 },
      { ...answer, status: 600 },
      { ...answer, status: "200" },
      { ...answer, contentType: "x".repeat(257) },
      { ...answer, contentType: "text/html\r\nx: y" },
      { ...answer, body: "x".repeat(RELAY_BODY_MAX + 1) },
      { ...answer, body: null },
      { ...answer, headers: {} },
    ]) {
      expect(() => parseRestAnswer(bad), JSON.stringify(bad).slice(0, 80)).toThrow();
    }
  });

  it("says a restart is under way, and nothing else", () => {
    expect(parseRestartAnswer({ state: "restarting" })).toEqual({ state: "restarting" });
    for (const bad of [{ state: "restarted" }, {}, { state: "restarting", x: 1 }, null]) {
      expect(() => parseRestartAnswer(bad)).toThrow();
    }
  });
});
