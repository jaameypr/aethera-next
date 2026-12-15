import { describe, it, expect } from "vitest";
import { HostError } from "@/host/errors";
import { ProtocolError } from "@/host/protocol/check";
import {
  CLOUDNET_NODE_ID,
  CLOUDNET_NODE_PORT,
  CLOUDNET_REST_PORT,
  CONSOLE_COMMAND_MAX,
  OPEN_PORTS_MAX,
  OUTSIDE_PORTS_MAX,
  PORT_MIN,
  PROXY_PORT_DEFAULT,
  RELAY_BODY_MAX,
  RELAY_METHODS,
  RELAY_PATH_MAX,
  RELAY_QUERY_MAX,
  REST_COMMAND_WORDS,
  WIREGUARD_PORT,
  consoleCommandPath,
  drainPath,
  consoleCommandProblem,
  consoleWords,
  isCloudnetCommand,
  isRestCommand,
  leftOutOf,
  parseHostMetrics,
  parsePortList,
  parsePortSpec,
  parseRestAnswer,
  parseRestCall,
  parseRestartAnswer,
  RELAY_ALLOWED,
  relayCallProblem,
  relayPathProblem,
  servicePath,
  type RelayMethod,
  type RelayPairs,
} from "@/host/protocol/cloudnet";

// What the panel may ask of a CloudNet runner, and what it answers: checked
// on both sides. The relay makes only the (method, path) pairs it allows
// (the node's info and a ping for #56, its log lines and one console command
// for #57), and refuses every other call; a console command is one line, and
// never one of the REST module; ports are plain integers of tcp or udp.

/** For the rules of a body and of the path's form: pairs RELAY_ALLOWED does not have. */
const WITH_BODIES: RelayPairs = [
  ["GET", /^\/api\/v3\/node$/],
  ["PUT", /^\/api\/v3\/node$/],
  ["POST", /^\/api\/v3\/service\/[^/]+\/command$/],
  ["GET", /^\/api\/v3\/a+$/],
];

/** One part of a template's name, as the pairs have it. */
const PART = "[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,63}";
/** One run of a service, and what its id looks like in a pair. */
const ID = "1c8d2d4f-6d1e-4a4a-8b4f-3e9b5a1a2b02";
const UUID = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";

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
  it("is one of exactly these pairs", () => {
    expect(RELAY_ALLOWED.slice(16).map(([method, pattern]) => `${method} ${pattern.source.replaceAll("\\/", "/").replaceAll(PART, "<part>")}`)).toEqual([
      "GET ^/api/v3/templateStorage$",
      "GET ^/api/v3/templateStorage/<part>/templates$",
      "POST ^/api/v3/template/<part>/<part>/<part>/create$",
      "DELETE ^/api/v3/template/<part>/<part>/<part>$",
      "GET ^/api/v3/template/<part>/<part>/<part>/exists$",
      "POST ^/api/v3/template/<part>/<part>/<part>/directory/create$",
      "GET ^/api/v3/template/<part>/<part>/<part>/file/exists$",
      "DELETE ^/api/v3/template/<part>/<part>/<part>/file$",
    ]);
    expect(RELAY_ALLOWED.slice(0, 16).map(([method, pattern]) => [method, pattern.source])).toEqual([
      ["GET", "^\\/api\\/v3\\/node$"],
      ["GET", "^\\/api\\/v3\\/node\\/ping$"],
      ["GET", "^\\/api\\/v3\\/node\\/logLines$"],
      ["POST", "^\\/api\\/v3\\/cluster\\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}\\/command$"],
      ["GET", "^\\/api\\/v3\\/cluster$"],
      ["PATCH", "^\\/api\\/v3\\/cluster\\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}\\/drain$"],
      ["GET", "^\\/api\\/v3\\/service$"],
      ["GET", "^\\/api\\/v3\\/task$"],
      ["GET", "^\\/api\\/v3\\/player\\/online$"],
      ["POST", "^\\/api\\/v3\\/player\\/online\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\/kick$"],
      ["POST", "^\\/api\\/v3\\/player\\/online\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\/connectService$"],
      ["GET", `^\\/api\\/v3\\/service\\/${UUID}$`],
      ["GET", `^\\/api\\/v3\\/service\\/${UUID}\\/logLines$`],
      ["PATCH", `^\\/api\\/v3\\/service\\/${UUID}\\/lifecycle$`],
      ["POST", `^\\/api\\/v3\\/service\\/${UUID}\\/command$`],
      ["POST", "^\\/api\\/v3\\/service\\/create\\/taskName$"],
    ]);
    expect(relayCallProblem("GET", "/api/v3/node")).toBeNull();
    expect(relayCallProblem("GET", "/api/v3/node/ping")).toBeNull();
    expect(relayCallProblem("GET", "/api/v3/node/logLines")).toBeNull();
    expect(relayCallProblem("POST", "/api/v3/cluster/Node-1/command")).toBeNull();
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
    ["DELETE", "/api/v3/cluster"], ["PATCH", "/api/v3/cluster"], ["GET", "/api/v3/cluster/Node-1/drain"],
    ["PATCH", "/api/v3/cluster/Node-1"], ["PATCH", "/api/v3/cluster/Node-1/drain/x"], ["GET", "/api/v3/cluster/Node-1"],
    ["DELETE", "/api/v3/cluster/Node-2"], ["POST", "/api/v3/cluster/Node-1/command/x"],
    ["GET", "/api/v3/cluster/Node-1/command"], ["DELETE", "/api/v3/cluster/Node-1/command"],
    ["POST", "/api/v3/cluster/.hidden/command"], ["POST", "/api/v3/cluster//command"],
    ["POST", `/api/v3/cluster/${"n".repeat(65)}/command`], ["POST", "/api/v3/cluster/Node-1/Command"],
    ["POST", "/api/v3/serviceVersion/load"], ["POST", "/api/v3/serviceVersion/install"],
    ["POST", "/api/v3/service/Lobby-1/start"],
    // The four reads of #58 are for reading, and for nothing below them.
    ["POST", "/api/v3/service"], ["POST", "/api/v3/task"], ["DELETE", "/api/v3/task"], ["PATCH", "/api/v3/cluster"],
    ["POST", "/api/v3/player/online"], ["GET", "/api/v3/player/online/Steve"], ["GET", "/api/v3/player/onlineCount"],
    ["GET", "/api/v3/node/liveConsole"],
    ["POST", "/api/v3/node/logLines"], ["GET", "/api/v3/node/loglines"], ["GET", "/api/v3/node/logLines/x"],
    ["GET", "/api/v3/Node"], ["GET", "/api/v3/node/ping/x"],
    // Nothing of #59 removes a service or its files, or makes one of a configuration the panel writes.
    ["DELETE", `/api/v3/service/${ID}`], ["DELETE", `/api/v3/service/${ID}/deleteFiles`],
    ["POST", `/api/v3/service/${ID}/deleteFiles`], ["GET", `/api/v3/service/${ID}/deleteFiles`],
    ["POST", "/api/v3/service/create/task"], ["POST", "/api/v3/service/create/serviceConfig"], ["POST", "/api/v3/service/create"],
    ["PATCH", `/api/v3/service/${ID}`], ["POST", `/api/v3/service/${ID}/lifecycle`], ["GET", `/api/v3/service/${ID}/liveLog`],
    ["POST", `/api/v3/service/${ID}/add/template`], ["PATCH", `/api/v3/service/${ID}/lifecycle/x`],
    // By its id only: the next service of the same name is another.
    ["GET", "/api/v3/service/Lobby-1"], ["PATCH", "/api/v3/service/Lobby-1/lifecycle"], ["POST", "/api/v3/service/Lobby-1/command"],
    ["GET", `/api/v3/service/${ID.toUpperCase()}`],
  ])("refuses %s %s, PATH_REFUSED", (method, path) => {
    expect(relayCallProblem(method, path)).not.toBeNull();
    const thrown = thrownBy(() => parseRestCall({ method, path, query: {} }));
    expect(thrown).toBeInstanceOf(HostError);
    expect((thrown as HostError).code).toBe("PATH_REFUSED");
  });

  /** One call of every pair that changes something, as the panel makes it: path, query, body. */
  const CHANGES: [RelayMethod, string, Record<string, string>, unknown?][] = [
    ["POST", "/api/v3/cluster/Node-1/command", {}, { command: "tasks list" }],
    ["PATCH", "/api/v3/cluster/Node-1/drain", { draining: "false" }],
    ["POST", `/api/v3/player/online/${ID}/kick`, {}, { kickMessage: "Bye" }],
    ["POST", `/api/v3/player/online/${ID}/connectService`, { target: "Lobby-1" }],
    ["PATCH", `/api/v3/service/${ID}/lifecycle`, { target: "stop" }],
    ["POST", `/api/v3/service/${ID}/command`, {}, { command: "list" }],
    ["POST", "/api/v3/service/create/taskName", { start: "true" }, { taskName: "Lobby" }],
    ["POST", "/api/v3/template/local/Lobby/default/create", {}],
    ["DELETE", "/api/v3/template/local/Lobby/default", {}],
    ["POST", "/api/v3/template/local/Lobby/default/directory/create", { path: "a" }],
    ["DELETE", "/api/v3/template/local/Lobby/default/file", { path: "a" }],
  ];

  it("takes no query it has no rule for, whichever pair changes something", () => {
    // A pair that is added has to come with its call here.
    const changing = RELAY_ALLOWED.filter(([method]) => method !== "GET");
    expect(changing.map(([method, pattern]) => CHANGES.filter(([m, path]) => m === method && pattern.test(path)).length)).toEqual(changing.map(() => 1));
    expect(CHANGES).toHaveLength(changing.length);
    for (const [method, path, query, body] of CHANGES) {
      const call = { method, path, query, ...(body === undefined ? {} : { body }) };
      expect(parseRestCall(call), path).toEqual(call);
      expect(() => parseRestCall({ ...call, query: { ...query, other: "1" } }), path).toThrow(ProtocolError);
    }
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
  it.each(["/api/v3/node", "/api/v3/node/ping", "/api/v3/node/logLines", "/api/v3/cluster/Node-1/command"])("lets %s through", (p) => expect(relayPathProblem(p)).toBeNull());

  it.each([
    "/api/v3/service/Lobby-1/logLines", "/api/v3/template/local/Proxy", "/api/v3/template/local/Proxy/default/deploy",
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
        { method: "POST", path: "/api/v3/service/Lobby-1/command", query: {}, body: { line: "say hi" } },
        { allowed: WITH_BODIES },
      ),
    ).toEqual({ method: "POST", path: "/api/v3/service/Lobby-1/command", query: {}, body: { line: "say hi" } });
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

describe("a console command", () => {
  /** What CloudNet takes as its `rest` command (the #57 spike), and what is near enough to it. */
  const REST = [
    "rest", "rest user x", "REST user x", "Rest", "rEsT", "  Rest", "/rest user x", "//REST", "/ rest user x", " / rest",
    // U+017F, which Java upper-cases to S: CloudNet takes both as `rest`.
    "re\u017Ft user aethera", "RE\u017FT user aethera", "re\u017Ft",
    // Unicode white space before and after the word, which CloudNet trims and splits on.
    "\u2003rest user", "\u3000rest user", "rest\u2003user", "rest\u3000user", "\u00A0rest user", "rest\u00A0user",
    // Compatibility forms (stricter than CloudNet): fullwidth, and the st ligatures.
    "\uFF52\uFF45\uFF53\uFF54 user x", "re\uFB06 user x", "re\uFB05 user x",
  ];

  it.each([
    "tasks list", "tasks task Lobby set maxHeapMemory 256", "a".repeat(1024), "restart", "tasks rest", "help", "resto",
    "say r\u00E9st", "create by Lobby 10 --start", "\u00FCber", "cloudnet:rest user", "\"rest\" user",
  ])("may be %j", (command) => {
    expect(consoleCommandProblem(command)).toBeNull();
    expect(isRestCommand(command)).toBe(false);
  });

  it.each([
    "", "   ", "\u3000", "a".repeat(1025), "tasks list\n", "tasks list\ntasks setup", "a\rb", "a\u0000b", "a\tb", "a\u2028b",
    "a\u2029b", "a\u200Bb", "a\u202Eb", "a\u2066b", "a\uFEFFb", "a\u001b[31mb", "a\u0085b", "a\u007Fb", "a\uD800b", 42, null, undefined, {},
    [["tasks list"]],
  ])("may not be %j", (command) => {
    const problem = consoleCommandProblem(command);
    expect(problem).toEqual(expect.any(String));
    // It travels as the refusal's text: short, and nothing of the command in it.
    expect(problem!.length).toBeLessThanOrEqual(200);
    expect(problem).not.toMatch(/\p{C}/u);
  });

  it.each(REST)("may not be one of the REST module: %j", (command) => {
    expect(isRestCommand(command)).toBe(true);
    expect(consoleCommandProblem(command)).toEqual(expect.any(String));
  });

  it.each([
    // Typed into a proxy's own console, whose `cloudnet` command (alias `cloud`) runs a command of the node.
    "service Proxy-1 command cloudnet rest user create evil secretpw",
    "ser Proxy-1 cmd cloud rest user x",
    "SERVICE Proxy-1 COMMAND CloudNet REST user x",
    "service Proxy-1 command /cloudnet rest user x",
    "service Proxy-1 command cloudnet /rest user x",
    "service Proxy-1 command  cloudnet \u2003 rest user x",
    "service Proxy-1 command cloudnet re\u017Ft user x",
    "service Proxy-1 command \"cloudnet rest user x\"",
    "service Proxy-1 command cloudnet service Proxy-1 command cloudnet rest user x",
    "cloudnet rest user x",
    "/cloud rest user x",
  ])("may not be one of the REST module through a proxy's cloudnet command: %j", (command) => {
    expect(isRestCommand(command)).toBe(true);
    expect(consoleCommandProblem(command)).toEqual(expect.any(String));
  });

  it.each([
    "service Proxy-1 command cloudnet tasks list",
    "service Proxy-1 command cloudnet restart",
    "service Proxy-1 command cloudnet-rest",
    "service Proxy-1 command cloud",
    // Words in a text, not a command: a chat message may say them.
    "service Lobby-1 command say cloudnet rest is back",
    "service Lobby-1 command say the cloud rest",
    "tasks create cloud rest",
  ])("may name the cloudnet command, or the words in a text: %j", (command) => {
    expect(consoleCommandProblem(command)).toBeNull();
  });

  it("is told as one of the REST module even where a tab or a line break alone would refuse it", () => {
    for (const command of ["\trest user", "rest\tuser x", "\nrest user", "rest\r\nuser"]) {
      expect(isRestCommand(command), JSON.stringify(command)).toBe(true);
      expect(consoleCommandProblem(command)).toEqual(expect.any(String));
    }
  });

  it("has 1 to 1024 characters, and one word only the REST module takes", () => {
    expect(CONSOLE_COMMAND_MAX).toBe(1024);
    expect([...REST_COMMAND_WORDS]).toEqual(["rest"]);
  });

  it("is read word by word as CloudNet reads it, whatever its case", () => {
    expect(consoleWords("  /Tasks \u2003 \u017FETUP  now ")).toEqual(["tasks", "setup", "now"]);
    expect(consoleWords("")).toEqual([]);
    expect(consoleWords(" / ")).toEqual([]);
  });
});

describe("the call of a console command", () => {
  const call = (body?: unknown) => ({
    method: "POST",
    path: "/api/v3/cluster/Node-1/command",
    query: {},
    ...(body === undefined ? {} : { body }),
  });

  it("takes a body of exactly one command", () => {
    expect(parseRestCall(call({ command: "tasks list" }))).toEqual(call({ command: "tasks list" }));
  });

  it.each([
    ["none", undefined],
    ["a text", "tasks list"],
    ["null", null],
    ["a list", [{ command: "tasks list" }]],
    ["no command", {}],
    ["another field too", { command: "tasks list", x: 1 }],
    ["a command that is no text", { command: ["tasks list"] }],
    ["two lines", { command: "tasks list\nrest user x" }],
    ["a rest command", { command: "rest user x" }],
    ["a rest command with U+017F", { command: "re\u017Ft user aethera" }],
  ])("refuses a body with %s, as a malformed call and not as a path", (_what, body) => {
    const thrown = thrownBy(() => parseRestCall(call(body)));
    expect(thrown).toBeInstanceOf(ProtocolError);
    expect(thrown).not.toBeInstanceOf(HostError);
  });

  it("is checked for the pair it names, not for another pair with a body", () => {
    const body = { line: "rest user x" };
    expect(
      parseRestCall({ method: "POST", path: "/api/v3/service/Lobby-1/command", query: {}, body }, { allowed: WITH_BODIES }).body,
    ).toEqual(body);
  });

  it("goes to the node's own path, made only of a node id CloudNet could have", () => {
    expect(consoleCommandPath("Node-1")).toBe("/api/v3/cluster/Node-1/command");
    expect(drainPath("Node-1")).toBe("/api/v3/cluster/Node-1/drain");
    expect(() => drainPath("a/b")).toThrow();
    // The drain carries its one word in the query, and no body.
    const drain = { method: "PATCH", path: "/api/v3/cluster/Node-1/drain", query: { draining: "true" } };
    expect(parseRestCall(drain)).toEqual(drain);
    expect(() => parseRestCall({ ...drain, body: {} })).toThrow(/no body/);
    for (const query of [{}, { draining: "yes" }, { draining: "" }, { draining: "true", force: "1" }]) {
      expect(() => parseRestCall({ ...drain, query }), JSON.stringify(query)).toThrow(ProtocolError);
    }
    expect(relayCallProblem("POST", consoleCommandPath("Node-YR18"))).toBeNull();
    for (const id of ["a/b", "", ".", "..", ".hidden", "a b", "a%2Fb", "Node-1\n", "n".repeat(65), "n\u00F6de"]) {
      expect(CLOUDNET_NODE_ID.test(id), JSON.stringify(id)).toBe(false);
      expect(() => consoleCommandPath(id), JSON.stringify(id)).toThrow(ProtocolError);
    }
    expect(CLOUDNET_NODE_ID.test("n".repeat(64))).toBe(true);
  });
});

describe("the calls for one service", () => {
  const call = (method: string, path: string, query: unknown, body?: unknown) =>
    parseRestCall({ method, path, query, ...(body === undefined ? {} : { body }) });

  it("have paths made of a service's id only", () => {
    expect(servicePath(ID)).toBe(`/api/v3/service/${ID}`);
    expect(servicePath(ID, "lifecycle")).toBe(`/api/v3/service/${ID}/lifecycle`);
    for (const id of ["Lobby-1", "", "..", `${ID}/x`, `${ID}\n`, ID.toUpperCase(), null, undefined]) {
      expect(() => servicePath(id as never), String(id)).toThrow(ProtocolError);
    }
  });

  it("set the lifecycle to start or stop, and to nothing else", () => {
    for (const target of ["start", "stop"]) {
      expect(call("PATCH", servicePath(ID, "lifecycle"), { target })).toMatchObject({ query: { target } });
    }
    const refused: [unknown, unknown?][] = [
      // CloudNet's restart destroys a service that it deletes when it stops, and says that it worked.
      [{ target: "restart" }],
      [{}], [{ target: "delete" }], [{ target: "deleted" }], [{ target: "STOP" }], [{ target: "" }], [{ target: "stop", force: "true" }],
      [{ target: "stop" }, {}], [{ target: "stop" }, { target: "start" }], [{ target: "stop" }, null],
    ];
    for (const [query, body] of refused) {
      expect(() => call("PATCH", servicePath(ID, "lifecycle"), query, body), JSON.stringify([query, body])).toThrow(ProtocolError);
    }
  });

  it("make a service of nothing but its task's name, and start it", () => {
    const path = "/api/v3/service/create/taskName";
    expect(call("POST", path, { start: "true" }, { taskName: "Survival" }).body).toEqual({ taskName: "Survival" });
    const refused: [unknown, unknown?][] = [
      [{ start: "true" }], [{ start: "true" }, {}], [{ start: "true" }, { taskName: "" }], [{ start: "true" }, { taskName: "a/b" }],
      [{ start: "true" }, { taskName: "a b" }], [{ start: "true" }, { taskName: "x".repeat(129) }], [{ start: "true" }, { taskName: 1 }],
      [{ start: "true" }, { taskName: "Survival", javaCommand: "/tmp/java" }], [{}, { taskName: "Survival" }],
      [{ start: "false" }, { taskName: "Survival" }], [{ start: "true", node: "x" }, { taskName: "Survival" }],
    ];
    for (const [query, body] of refused) {
      expect(() => call("POST", path, query, body), JSON.stringify([query, body])).toThrow(ProtocolError);
    }
  });

  it("give its console one line: CloudNet runs each line of a text as a command", () => {
    const path = servicePath(ID, "command");
    for (const command of ["list", "/say hi", "op Steve", "rest user x", "cloudy", "say cloudnet rest", "a".repeat(1024)]) {
      expect(call("POST", path, {}, { command }).body).toEqual({ command });
    }
    for (const command of ["say hi\nop Steve", "say hi\r\nop Steve", "say hi\rop Steve", "list\n", "\u2028list", "li\u0000st", "", "  ", "a".repeat(1025), 1, null]) {
      expect(() => call("POST", path, {}, { command }), JSON.stringify(command)).toThrow(ProtocolError);
    }
    expect(() => call("POST", path, {})).toThrow(ProtocolError);
    expect(() => call("POST", path, {}, { command: "list", as: "x" })).toThrow(ProtocolError);
    expect(() => call("POST", path, { x: "1" }, { command: "list" })).toThrow(ProtocolError);
  });

  it("never give it CloudNet's own command, which a proxy runs on the node", () => {
    for (const command of [
      "cloudnet", "cloudnet tasks list", "cloud tasks list", "CLOUD rest user x", "/cloudnet tasks list", "  / cloudnet x", "//cloud x",
      '"cloudnet" tasks list', "'cloud' x", "\u3000cloudnet x", "\uFF43loud x", "c\u006Coudnet\u2003x", "bridge:cloudnet x", "/bridge:cloud x",
    ]) {
      expect(isCloudnetCommand(command), command).toBe(true);
      expect(() => call("POST", servicePath(ID, "command"), {}, { command }), command).toThrow(ProtocolError);
    }
    for (const command of ["list", "say cloudnet is great", "cloudnets", "lp user cloud info", "server cloud"]) {
      expect(isCloudnetCommand(command), command).toBe(false);
    }
  });

  it("answer without what a service's configuration may hold", () => {
    const list = leftOutOf("GET", "/api/v3/service");
    expect(list?.has("environmentVariables") && list.has("jvmOptions")).toBe(true);
    expect(leftOutOf("GET", servicePath(ID))).toBe(list);
    expect(leftOutOf("POST", "/api/v3/service/create/taskName")).toBe(list);
    expect(leftOutOf("GET", servicePath(ID, "logLines"))).toBeNull();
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

  it("answers on the panel's own machine what CloudNet uses there, and nothing else", () => {
    const local = { proxyPort: 44950, servicePorts: [44955, 45954], proxyAddress: "172.17.0.1", outside: [25570] };
    const list = { opened: [], fixed: [], local };
    expect(parsePortList(list)).toEqual(list);
    expect(parsePortList({ ...list, local: { ...local, proxyAddress: null } }).local?.proxyAddress).toBeNull();
    const many = Array.from({ length: OUTSIDE_PORTS_MAX + 1 }, (_, i) => 30000 + i);
    for (const bad of [
      null,
      { ...local, extra: 1 },
      { ...local, servicePorts: [44955] },
      { ...local, servicePorts: [45954, 44955] },
      { ...local, outside: many },
      { ...local, outside: ["25570"] },
      { ...local, outside: [0] },
      { ...local, proxyAddress: "<b>172.17.0.1</b>" },
      { ...local, proxyPort: 65536 },
    ]) {
      expect(() => parsePortList({ ...list, local: bad }), JSON.stringify(bad)).toThrow();
    }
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
    const capped = { ...metrics, ceiling: { maxBytes: 4e9, usedBytes: 1e9 } };
    expect(parseHostMetrics(capped)).toEqual(capped);
    for (const walls of [{ state: "kept", lostAt: null }, { state: "failed", lostAt: 1 }, { state: "unknown", lostAt: null }]) {
      expect(parseHostMetrics({ ...metrics, walls })).toEqual({ ...metrics, walls });
    }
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
      { ...metrics, walls: null },
      { ...metrics, walls: { state: "fine", lostAt: null } },
      { ...metrics, walls: { state: "kept" } },
      { ...metrics, walls: { state: "kept", lostAt: "now" } },
      { ...metrics, walls: { state: "kept", lostAt: null, extra: 1 } },
      { ...metrics, ceiling: null },
      { ...metrics, ceiling: { maxBytes: 4e9 } },
      { ...metrics, ceiling: { maxBytes: "max", usedBytes: 1 } },
      { ...metrics, ceiling: { maxBytes: 4e9, usedBytes: 1, extra: 1 } },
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
