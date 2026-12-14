import { describe, it, expect } from "vitest";
import { generateKeyPair } from "@/host/protocol/keys";
import {
  ORDER_MAX_CHARS,
  ORDER_RESULTS,
  ORDER_TYPES,
  isOrderType,
  openOrder,
  orderTimeoutMs,
  answerMaxBytes,
  PROTOCOL,
  PROTOCOL_MIN,
  parseEventBatch,
  parseStreamPush,
  signOrder,
} from "@/host/protocol/messages";
import { parseRoutingState } from "@/host/protocol/results";
import { parseReport } from "@/host/protocol/reports";

// What a runner answers to the orders of stage 3, and what it reports on its
// own: everything is checked by the panel before it looks at it.

const ID = "a".repeat(64);
const SHORT_ID = "abcdef012345";

describe("the orders a panel may give a node", () => {
  it("are a fixed list: containers, ports, the server's folder and text files, the node, nothing to run a command", () => {
    for (const type of [
      "containers.deploy",
      "containers.inspect",
      "containers.givenEnv",
      "containers.start",
      "containers.stop",
      "containers.remove",
      "containers.list",
      "containers.listRunningServers",
      "containers.pullImage",
      "containers.sendLine",
      "containers.tailLogs",
      "containers.metrics",
      "containers.followLogs",
      "containers.followMetrics",
      "stream.stop",
      "ports.check",
      "serverDir.ensure",
      "serverDir.size",
      "textFiles.read",
      "textFiles.write",
      "textFiles.create",
      "textFiles.find",
      "node.uptime",
      "node.autonomy",
      "node.version",
      "node.capacity",
    ]) {
      expect(isOrderType(type), type).toBe(true);
    }
    expect(ORDER_TYPES.some((t) => /(^|\.)(exec|shell|run|command|spawn)\b/i.test(t))).toBe(false);
    expect(isOrderType("containers.exec")).toBe(false);
  });

  it("carry a text file's worth: an order of several MiB opens, one beyond the limit does not", () => {
    const panel = generateKeyPair();
    const order = (content: string) =>
      signOrder(panel.privateKeyPem, {
        id: 1,
        type: "textFiles.write",
        args: { content },
        nodeId: "65f0000000000000000000a1",
        generation: 1,
        issuedAt: 1,
        session: "s",
      });
    expect(openOrder(order("x".repeat(3 * 1024 * 1024)), panel.publicKey, "65f0000000000000000000a1").id).toBe(1);
    expect(() => openOrder(order("x".repeat(ORDER_MAX_CHARS)), panel.publicKey, "65f0000000000000000000a1")).toThrow(
      /size/,
    );
  });

  it("give a deploy and a pull the time an image takes, and a stop its own timeout and more", () => {
    expect(orderTimeoutMs("containers.deploy", {})).toBeGreaterThanOrEqual(15 * 60_000);
    expect(orderTimeoutMs("containers.pullImage", {})).toBeGreaterThanOrEqual(15 * 60_000);
    expect(orderTimeoutMs("containers.stop", { timeoutSeconds: 70 })).toBeGreaterThan(70_000 + 15_000);
    expect(orderTimeoutMs("containers.remove", { how: { mode: "graceful", stopTimeoutSeconds: 70 } })).toBeGreaterThan(
      85_000,
    );
    expect(orderTimeoutMs("containers.inspect", {})).toBe(30_000);
  });
});

describe("a runner's answers", () => {
  const parse = (type: string, result: unknown) => ORDER_RESULTS[type as keyof typeof ORDER_RESULTS](result);

  it("take a deployed container and refuse an id that is no container id", () => {
    expect(parse("containers.deploy", { containerId: ID, status: "running" })).toEqual({ containerId: ID, status: "running" });
    expect(() => parse("containers.deploy", { containerId: "../x", status: "running" })).toThrow();
    expect(() => parse("containers.deploy", { containerId: ID, status: "running", extra: 1 })).toThrow();
  });

  it("take an inspection or none, with labels of a server only", () => {
    expect(parse("containers.inspect", null)).toBeNull();
    const seen = {
      state: { running: true, exitCode: 0, oomKilled: false, status: "running", startedAt: "2026-12-06T10:00:00Z" },
      labels: { "aethera.type": "minecraft", "aethera.project": "p", "aethera.identifier": "s" },
    };
    expect(parse("containers.inspect", seen)).toEqual(seen);
    expect(parse("containers.inspect", { state: null, labels: {} })).toEqual({ state: null, labels: {} });
    expect(() => parse("containers.inspect", { ...seen, labels: { "aethera.x": "y".repeat(2000) } })).toThrow();
    expect(() => parse("containers.inspect", { ...seen, state: { ...seen.state, exitCode: "0" } })).toThrow();
    expect(() =>
      parse("containers.inspect", {
        ...seen,
        labels: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`aethera.l${i}`, "x"])),
      }),
    ).toThrow();
  });

  it("take a container's env as a list of variables, or none for a container that is not there", () => {
    expect(parse("containers.givenEnv", null)).toBeNull();
    expect(parse("containers.givenEnv", ["EULA=TRUE", "LD_PRELOAD=/data/x.so"])).toEqual(["EULA=TRUE", "LD_PRELOAD=/data/x.so"]);
    expect(parse("containers.givenEnv", [])).toEqual([]);
    expect(() => parse("containers.givenEnv", "EULA=TRUE")).toThrow();
    expect(() => parse("containers.givenEnv", [1])).toThrow();
    expect(() => parse("containers.givenEnv", ["A=" + "x".repeat(34 * 1024)])).toThrow();
    expect(() => parse("containers.givenEnv", Array.from({ length: 1025 }, (_, i) => `A${i}=1`))).toThrow();
  });

  it("take nothing for an order that answers nothing", () => {
    for (const type of ["containers.start", "containers.stop", "containers.remove", "containers.sendLine", "stream.stop"]) {
      expect(parse(type, undefined)).toBeUndefined();
      expect(parse(type, null)).toBeUndefined();
      expect(() => parse(type, { anything: 1 })).toThrow();
    }
  });

  it("take log lines up to the host's limits", () => {
    const entries = [{ stream: "stdout", timestamp: "2026-12-06T10:00:00.000Z", message: "<b>Hi</b>" }];
    expect(parse("containers.tailLogs", entries)).toEqual(entries);
    expect(() => parse("containers.tailLogs", [{ ...entries[0], stream: "stdin" }])).toThrow();
    expect(() => parse("containers.tailLogs", new Array(5001).fill(entries[0]))).toThrow();
  });

  it("take metrics, a port check, a folder size and text file answers in range", () => {
    expect(
      parse("containers.metrics", {
        time: 1,
        cpu: { percent: 12.5, cores: 4 },
        memory: { usedBytes: 10, limitBytes: 20, percent: 50 },
      }),
    ).toMatchObject({ cpu: { percent: 12.5 } });
    expect(() =>
      parse("containers.metrics", { time: 1, cpu: { percent: -1, cores: 4 }, memory: { usedBytes: 1, limitBytes: 2, percent: 1 } }),
    ).toThrow();

    expect(parse("ports.check", { status: "free" })).toEqual({ status: "free" });
    expect(parse("ports.check", { status: "taken", by: "container", container: "x" })).toEqual({
      status: "taken",
      by: "container",
      container: "x",
    });
    expect(() => parse("ports.check", { status: "taken", by: "someone" })).toThrow();

    expect(parse("serverDir.size", 1234)).toBe(1234);
    expect(() => parse("serverDir.size", -1)).toThrow();

    expect(parse("textFiles.read", { status: "ok", content: "motd=x" })).toEqual({ status: "ok", content: "motd=x" });
    expect(parse("textFiles.read", { status: "missing" })).toEqual({ status: "missing" });
    expect(() => parse("textFiles.read", { status: "ok" })).toThrow();
    expect(parse("textFiles.write", { status: "not-plain" })).toEqual({ status: "not-plain" });
    expect(parse("textFiles.find", { files: [{ path: "config/a.yml", size: 3 }], counted: 1 })).toEqual({
      files: [{ path: "config/a.yml", size: 3 }],
      counted: 1,
    });
    expect(parse("node.uptime", { uptimeSeconds: 12 })).toEqual({ uptimeSeconds: 12 });
  });

  it("take a container list of a few thousand at most", () => {
    const one = {
      id: ID,
      name: "aethera-mc-p-s",
      image: "itzg/minecraft-server:java21",
      state: "running",
      status: "Up 2 minutes",
      ports: [{ privatePort: 25565, publicPort: 25565, type: "tcp" }],
      created: 1,
    };
    expect(parse("containers.list", [one])).toEqual([one]);
    expect(() => parse("containers.list", new Array(2001).fill(one))).toThrow();
    expect(parse("containers.listRunningServers", [{ id: SHORT_ID, state: "running", labels: {} }])).toHaveLength(1);
  });
});

describe("events a runner reports", () => {
  const die = {
    action: "die",
    containerId: ID,
    attributes: { "aethera.type": "minecraft", "aethera.project": "p", "aethera.identifier": "s", exitCode: "1" },
    time: 1_700_000_000_000,
    timeNano: 1_700_000_000_000_000_000,
  };

  it("are taken in a batch, each checked", () => {
    expect(parseEventBatch({ type: "container", events: [die] })).toEqual([die]);
  });

  it("drop what the panel does not read, and refuse what is not an event", () => {
    const [kept] = parseEventBatch({
      type: "container",
      events: [{ ...die, attributes: { ...die.attributes, "com.docker.compose.project": "x" } }],
    });
    expect(kept.attributes).not.toHaveProperty("com.docker.compose.project");
    expect(() => parseEventBatch({ type: "container", events: [{ ...die, containerId: "x" }] })).toThrow();
    expect(() => parseEventBatch({ type: "container", events: new Array(501).fill(die) })).toThrow();
    expect(() => parseEventBatch({ type: "other", events: [] })).toThrow();
    // An action the panel does not handle is left out, not refused.
    expect(parseEventBatch({ type: "container", events: [{ ...die, action: "exec_start" }] })).toEqual([]);
  });
});

describe("stream data a runner pushes", () => {
  const stream = "A".repeat(22);

  it("is taken with lines, samples, an end and the streams still open", () => {
    const push = {
      items: [
        { stream, lines: [{ stream: "stdout", message: "hello", timestamp: "2026-12-06T10:00:00Z" }] },
        { stream, metrics: [{ time: 1, cpu: { percent: 1, cores: 1 }, memory: { usedBytes: 1, limitBytes: 2, percent: 50 } }] },
        { stream, end: "container is gone" },
      ],
      alive: [stream],
    };
    expect(parseStreamPush(push)).toEqual(push);
  });

  it("refuses a stream id that is not one, and more than a push may hold", () => {
    expect(() => parseStreamPush({ items: [{ stream: "../x", end: "x" }], alive: [] })).toThrow();
    expect(() => parseStreamPush({ items: [], alive: new Array(200).fill(stream) })).toThrow();
  });
});

describe("what a runner reports it did alone", () => {
  const id = "B".repeat(22);
  const server = { projectKey: "p", identifier: "s" };

  it("is a short list of known kinds", () => {
    const items = [
      { id, type: "booted", at: 1 },
      { id, type: "boot-started", at: 1, server, containerId: ID },
      { id, type: "boot-missing", at: 1, server },
      { id, type: "crash-stopped", at: 1, server, containerId: ID, count: 3, exitCode: 1, oom: false, firstAt: 1 },
    ];
    expect(parseReport({ items })).toEqual(items);
  });

  it("refuses an unknown kind, a server reference that names a path, and more than 200 items", () => {
    expect(() => parseReport({ items: [{ id, type: "started-a-shell", at: 1 }] })).toThrow();
    expect(() =>
      parseReport({ items: [{ id, type: "boot-missing", at: 1, server: { projectKey: "..", identifier: "s" } }] }),
    ).toThrow();
    expect(() => parseReport({ items: new Array(201).fill({ id, type: "booted", at: 1 }) })).toThrow();
  });
});

describe("the routing orders", () => {
  const state = {
    router: "running",
    current: true,
    startedAt: 1,
    detail: null,
    routes: [{ name: "survival", live: true }, { name: "creative", live: false, reason: "no-container" }],
    networks: 2,
  };

  it("are in the list, speak protocol 3 and keep serving protocol 2", () => {
    for (const type of ["routing.apply", "routing.status", "routing.restartRouter"]) {
      expect(isOrderType(type), type).toBe(true);
      expect(typeof ORDER_RESULTS[type as keyof typeof ORDER_RESULTS]).toBe("function");
      expect(answerMaxBytes(type as never)).toBe(256 * 1024);
    }
    expect(PROTOCOL).toBe(3);
    expect(PROTOCOL_MIN).toBe(2);
  });

  it("give an apply and a restart ten minutes", () => {
    expect(orderTimeoutMs("routing.apply", {})).toBe(600_000);
    expect(orderTimeoutMs("routing.restartRouter", {})).toBe(600_000);
  });

  it("answer a state: exact fields, a router word of the set, at most 1000 routes, a short detail", () => {
    expect(parseRoutingState(state)).toEqual(state);
    expect(parseRoutingState({ ...state, detail: "Docker said no" }).detail).toBe("Docker said no");
    expect(parseRoutingState({ ...state, detail: "a\nb" }).detail).toBe("a b");
    const routes = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `s${i}`, live: true }));
    expect(parseRoutingState({ ...state, routes: routes(1000) }).routes).toHaveLength(1000);
    expect(() => parseRoutingState({ ...state, extra: 1 })).toThrow();
    expect(() => parseRoutingState({ ...state, router: "broken" })).toThrow();
    expect(() => parseRoutingState({ ...state, routes: routes(1001) })).toThrow();
    expect(() => parseRoutingState({ ...state, detail: "x".repeat(4097) })).toThrow();
    expect(() => parseRoutingState({ ...state, routes: [{ name: "a", live: true, backend: "x:1" }] })).toThrow();
    expect(() => parseRoutingState({ ...state, routes: [{ name: "A b", live: true }] })).toThrow();
    expect(() => parseRoutingState({ ...state, routes: [{ name: "a", live: true, reason: "other" }] })).toThrow();
    // A name the wish held twice (#92).
    const twice = [{ name: "a", live: false, reason: "name-twice" }];
    expect(parseRoutingState({ ...state, routes: twice }).routes).toEqual(twice);
    expect(() => parseRoutingState({ ...state, current: "yes" })).toThrow();
  });
});
