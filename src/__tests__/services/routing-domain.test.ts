import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { fakeHost } from "../nodes/harness/fake-host";

// A host's players' domain: how it is written, what refuses it, what is sent
// to the host, the router's state for the pages, and the DNS check.

const hosts = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
const online = vi.hoisted(() => ({ ids: new Set<string>() }));
const dns = vi.hoisted(() => ({
  answers: {} as Record<string, string[] | { code: string }>,
  asked: [] as string[],
}));

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => hosts.byId.get("local"),
    hostFor: (record: { host?: string | null } | null | undefined) =>
      hosts.byId.get(!record?.host ? "local" : record.host) ?? real.hostFor(record),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => online.ids.has(id),
}));
vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async () => ({})),
}));
vi.mock("node:dns/promises", () => {
  class Resolver {
    constructor(_options?: unknown) {}
    private async answer(name: string, family: "A" | "AAAA"): Promise<string[]> {
      dns.asked.push(`${family} ${name}`);
      const key = family === "A" ? "a" : "aaaa";
      const hit = dns.answers[key] ?? dns.answers.any;
      if (hit && !Array.isArray(hit)) throw Object.assign(new Error(hit.code), { code: hit.code });
      return (family === "A" ? hit : (dns.answers.aaaa as string[] | undefined)) ?? [];
    }
    resolve4(name: string) {
      return this.answer(name, "A");
    }
    resolve6(name: string) {
      return this.answer(name, "AAAA");
    }
  }
  return { Resolver, default: { Resolver } };
});

let mongo: MongoMemoryServer;
let service: typeof import("@/lib/routing/routing.service");
let dnsCheck: typeof import("@/lib/routing/dns-check");
let sync: typeof import("@/lib/routing/routes-sync");
let runnerSupport: typeof import("@/lib/nodes/runner-support");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ServerMoveModel: typeof import("@/lib/db/models/server-move").ServerMoveModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

const someone = new mongoose.Types.ObjectId();
let counter = 0;
let local: ReturnType<typeof fakeHost>;
const remote = new Map<string, ReturnType<typeof fakeHost>>();

async function makeNode(extra: Record<string, unknown> = {}, isOnline = true) {
  counter += 1;
  const node = await NodeModel.create({
    name: `node-${counter}`,
    state: "active",
    createdBy: someone,
    runnerProtocol: 3,
    ...extra,
  });
  const id = node._id.toString();
  const host = fakeHost(`node-${counter}`);
  remote.set(id, host);
  hosts.byId.set(id, host.host);
  if (isOnline) online.ids.add(id);
  return id;
}

async function makeRouted(host: string | undefined, identifier: string) {
  counter += 1;
  return ServerModel.create({
    name: identifier,
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "latest",
    port: 20000 + counter,
    memory: 1024,
    ...(host ? { host } : {}),
    route: { name: identifier },
    routeKey: `${host ?? "local"}:${identifier}`,
  });
}

async function refusal(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    return error as { statusCode: number; code?: string; message: string; count?: number };
  }
  throw new Error("It was not refused");
}

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ServerMoveModel = (await import("@/lib/db/models/server-move")).ServerMoveModel;
  SystemSettingsModel = (await import("@/lib/db/models/system-settings")).SystemSettingsModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  runnerSupport = await import("@/lib/nodes/runner-support");
  sync = await import("@/lib/routing/routes-sync");
  service = await import("@/lib/routing/routing.service");
  dnsCheck = await import("@/lib/routing/dns-check");
  await ServerModel.syncIndexes();
  await NodeModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await ServerMoveModel.deleteMany({});
  await NodeModel.deleteMany({});
  await SystemSettingsModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  hosts.byId.clear();
  remote.clear();
  online.ids.clear();
  dns.answers = {};
  dns.asked = [];
  runnerSupport.forgetRunners();
  sync.forgetRoutes();
  delete process.env.AETHERA_LOCAL_HOST;
  local = fakeHost("local");
  hosts.byId.set("local", local.host);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("setting a players' domain", () => {
  it("stores 'Node1.MC.Example.com. ' as node1.mc.example.com and sends the host one wish", async () => {
    const id = await makeNode();
    await makeRouted(id, "alpha");
    const result = await service.setPlayersDomain(id, " Node1.MC.Example.com. ", someone.toString());

    expect(result).toEqual({ domain: "node1.mc.example.com", changedAddresses: 1 });
    expect((await NodeModel.findById(id).lean())?.playersDomain).toBe("node1.mc.example.com");
    expect(remote.get(id)!.routing.applied).toHaveLength(1);
    expect(remote.get(id)!.routing.applied[0]).toMatchObject({
      domain: "node1.mc.example.com",
      routes: [{ name: "alpha" }],
    });
    expect(await ProjectLogModel.findOne({ action: "NODE_CHANGED" }).lean()).toMatchObject({
      details: { nodeId: id, playersDomain: "node1.mc.example.com" },
    });
  });

  it("refuses bücher.de with DOMAIN_IDN and 'nonsense' with DOMAIN_INVALID (Review Focus 2)", async () => {
    const id = await makeNode();
    const idn = await refusal(service.setPlayersDomain(id, "bücher.de", someone.toString()));
    expect(idn).toMatchObject({ statusCode: 400, code: "DOMAIN_IDN", message: "Enter the domain in its xn-- form" });
    const bad = await refusal(service.setPlayersDomain(id, "nonsense", someone.toString()));
    expect(bad).toMatchObject({ statusCode: 400, code: "DOMAIN_INVALID", message: "Not a domain" });
    expect((await refusal(service.setPlayersDomain(id, 42, someone.toString()))).code).toBe("DOMAIN_INVALID");
    expect((await NodeModel.findById(id).lean())?.playersDomain).toBeUndefined();
    expect(remote.get(id)!.routing.applied).toHaveLength(0);
  });

  it("refuses a domain inside, around or equal to another host's (DOMAIN_TAKEN)", async () => {
    await makeNode({ playersDomain: "mc.example.com" });
    const id = await makeNode();
    for (const domain of ["mc.example.com", "node1.mc.example.com", "example.com"]) {
      expect(await refusal(service.setPlayersDomain(id, domain, someone.toString()))).toMatchObject({
        statusCode: 409,
        code: "DOMAIN_TAKEN",
      });
    }
    await SystemSettingsModel.create({ key: "system", playersDomain: "panel.example.org" });
    expect((await refusal(service.setPlayersDomain(id, "a.panel.example.org", someone.toString()))).code).toBe(
      "DOMAIN_TAKEN",
    );
    // A revoked node's domain is free again; a host's own domain is no conflict.
    await makeNode({ playersDomain: "old.example.net", state: "revoked" });
    await service.setPlayersDomain(id, "old.example.net", someone.toString());
    await service.setPlayersDomain(id, "old.example.net", someone.toString());
  });

  it("lets one of two hosts' domains saved at once win when they nest or are equal", async () => {
    const a = await makeNode();
    const b = await makeNode();
    const c = await makeNode();
    const set = (host: string, domain: string) => () => service.setPlayersDomain(host, domain, someone.toString());
    for (const pair of [
      [set(a, "mc.example.com"), set(b, "x.mc.example.com")],
      [set(c, "play.test"), set("local", "play.test")],
    ]) {
      const results = await Promise.allSettled(pair.map((save) => save()));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({
        statusCode: 409,
        code: "DOMAIN_TAKEN",
      });
    }
  });

  it("refuses a node whose runner speaks protocol 2 (ROUTING_NEEDS_UPDATE)", async () => {
    const id = await makeNode({ runnerProtocol: 2 });
    // Said the same way wherever routing waits for a runner update.
    expect(await refusal(service.setPlayersDomain(id, "mc.example.com", someone.toString()))).toMatchObject({
      statusCode: 409,
      code: "ROUTING_NEEDS_UPDATE",
      message: "The runner on this node is too old for routing: update it (Admin → Nodes)",
    });
    expect((await NodeModel.findById(id).lean())?.playersDomain).toBeUndefined();
    await NodeModel.updateOne({ _id: id }, { playersDomain: "mc.example.com" });
    expect(await refusal(service.restartHostRouter(id, someone.toString()))).toMatchObject({
      code: "ROUTING_NEEDS_UPDATE",
      message: "The runner on this node is too old for routing: update it (Admin → Nodes)",
    });
  });

  it("refuses 'local' while the panel's machine is off, and sets the system's domain otherwise", async () => {
    process.env.AETHERA_LOCAL_HOST = "off";
    expect(await refusal(service.setPlayersDomain("local", "mc.example.com", someone.toString()))).toMatchObject({
      statusCode: 409,
      code: "LOCAL_HOST_OFF",
    });
    delete process.env.AETHERA_LOCAL_HOST;
    expect(await service.setPlayersDomain("local", "MC.Example.com", someone.toString())).toEqual({
      domain: "mc.example.com",
      changedAddresses: 0,
    });
    expect((await SystemSettingsModel.findOne({ key: "system" }).lean())?.playersDomain).toBe("mc.example.com");
    expect(local.routing.applied).toHaveLength(1);
    expect(await ProjectLogModel.findOne({ action: "ROUTING_CHANGED" }).lean()).toMatchObject({
      details: { playersDomain: "mc.example.com" },
    });
  });

  it("says how many addresses change", async () => {
    const id = await makeNode({ playersDomain: "old.example.com" });
    await makeRouted(id, "alpha");
    await makeRouted(id, "bravo");
    await makeRouted(undefined, "elsewhere");
    expect((await service.setPlayersDomain(id, "new.example.com", someone.toString())).changedAddresses).toBe(2);
    expect((await service.setPlayersDomain(id, "new.example.com", someone.toString())).changedAddresses).toBe(0);
  });

  it("refuses while a move may bring a server of its own port 25565 to the host, or one is on its way with it (PORT_IN_USE)", async () => {
    const domainFor = (id: string) => service.setPlayersDomain(id, `d${counter}.example.com`, someone.toString());
    const move = (extra: Record<string, unknown>) =>
      ServerMoveModel.collection.insertOne({
        serverId: new mongoose.Types.ObjectId(),
        projectKey: "proj",
        identifier: "mover",
        serverName: "mover",
        startedBy: someone,
        state: "moving",
        step: "switched",
        warnSeconds: 0,
        wasRunning: false,
        stoppedByMove: false,
        ...extra,
      });
    const onItsWay = async (to: string, port: number, mark: Record<string, unknown> = {}) => {
      const server = await makeRouted(undefined, `mover${counter}`);
      await ServerModel.updateOne(
        { _id: server._id },
        { $unset: { route: 1, routeKey: 1 }, $set: { port, move: { id: new mongoose.Types.ObjectId(), to, since: new Date(), ...mark } } },
      );
    };
    const refused = async (id: string) => {
      expect(await refusal(domainFor(id))).toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
      expect((await NodeModel.findById(id).lean())?.playersDomain).toBeUndefined();
    };

    // Away on a move that goes back to 25565 if it fails, or on a going back an admin may give up.
    let id = await makeNode();
    await move({ from: id, to: "local", previousPort: 25565 });
    await refused(id);
    id = await makeNode();
    await move({ from: "local", to: id, state: "reverting", step: "revertRestoring", targetPort: 25565 });
    await refused(id);
    // On its way with 25565: given for the move, or its own.
    id = await makeNode();
    await onItsWay(id, 25570, { port: 25565 });
    await refused(id);
    id = await makeNode();
    await onItsWay(id, 25565);
    await refused(id);

    // Nothing it comes back to by name, from a move that ended, or on the host itself (the router waits).
    id = await makeNode();
    await move({ from: id, to: "local", previousPort: 25565, previousRoute: { name: "lobby" } });
    await move({ from: id, to: "local", state: "moved", step: "done", previousPort: 25565 });
    await onItsWay(id, 25565, { routeName: "lobby" });
    await makeRouted(id, "here");
    await ServerModel.updateOne({ identifier: "here" }, { $unset: { route: 1, routeKey: 1 }, $set: { port: 25565 } });
    expect((await domainFor(id)).domain).toMatch(/example\.com$/);
  });

  it("keeps the save when the host cannot be told", async () => {
    const id = await makeNode();
    remote.get(id)!.routing.apply = async () => {
      throw new Error("The node went away");
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await service.setPlayersDomain(id, "mc.example.com", someone.toString())).domain).toBe("mc.example.com");
    expect((await NodeModel.findById(id).lean())?.playersDomain).toBe("mc.example.com");
  });
});

describe("clearing a players' domain", () => {
  it("refuses while 2 routed servers are on the host, with count 2", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com" });
    await makeRouted(id, "alpha");
    await makeRouted(id, "bravo");
    const error = await refusal(service.setPlayersDomain(id, "", someone.toString()));
    expect(error).toMatchObject({ statusCode: 409, code: "ROUTED_SERVERS", count: 2 });
    expect((await NodeModel.findById(id).lean())?.playersDomain).toBe("mc.example.com");
  });

  it("counts a routed server on its way to the host", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com" });
    await ServerMoveModel.collection.insertOne({
      serverId: new mongoose.Types.ObjectId(),
      projectKey: "proj",
      identifier: "mover",
      serverName: "mover",
      from: "local",
      to: id,
      startedBy: someone,
      state: "moving",
      step: "copying",
      route: { name: "mover" },
      warnSeconds: 0,
      wasRunning: false,
      stoppedByMove: false,
    });
    expect((await refusal(service.setPlayersDomain(id, null, someone.toString()))).count).toBe(1);
  });

  it("sets routingOffPending and sends the router-off wish at once for an online node", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com" });
    expect(await service.setPlayersDomain(id, null, someone.toString())).toEqual({ domain: null, changedAddresses: 0 });
    const stored = await NodeModel.findById(id).lean();
    expect(stored?.playersDomain).toBeUndefined();
    expect(stored?.routingOffPending).toBeUndefined();
    expect(remote.get(id)!.routing.applied).toEqual([{ domain: null, routes: [] }]);
  });

  it("keeps routingOffPending for an offline node and sends the off-wish at the next connect", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com" }, false);
    await service.setPlayersDomain(id, "", someone.toString());
    expect((await NodeModel.findById(id).lean())?.routingOffPending).toBe(true);
    expect(remote.get(id)!.routing.applied).toHaveLength(0);

    online.ids.add(id);
    await sync.syncRoutes(id);
    expect(remote.get(id)!.routing.applied).toEqual([{ domain: null, routes: [] }]);
    expect((await NodeModel.findById(id).lean())?.routingOffPending).toBeUndefined();
  });

  it("does the same for the panel's own machine", async () => {
    await SystemSettingsModel.create({ key: "system", playersDomain: "mc.example.com" });
    await service.setPlayersDomain("local", null, someone.toString());
    expect(local.routing.applied).toEqual([{ domain: null, routes: [] }]);
    const stored = await SystemSettingsModel.findOne({ key: "system" }).lean();
    expect(stored?.playersDomain).toBeUndefined();
    expect(stored?.routingOffPending).toBeUndefined();
  });
});

describe("the router of a host", () => {
  const running = {
    router: "running" as const,
    current: true,
    startedAt: 1,
    detail: null,
    routes: [],
    networks: 0,
  };

  it("asks the host when the last state is older than maxAgeMs, and only then", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com" });
    const status = vi.fn(async () => running);
    remote.get(id)!.routing.status = status;

    const first = await service.routerView(id);
    expect(first).toMatchObject({ domain: "mc.example.com", routing: "on", online: true, state: running });
    expect(status).toHaveBeenCalledTimes(1);
    await service.routerView(id);
    expect(status).toHaveBeenCalledTimes(1);
    await service.routerView(id, { maxAgeMs: 0 });
    expect(status).toHaveBeenCalledTimes(2);
  });

  it("does not ask an offline node or a host with routing off", async () => {
    const away = await makeNode({ playersDomain: "mc.example.com" }, false);
    const off = await makeNode();
    const status = vi.fn(async () => running);
    remote.get(away)!.routing.status = status;
    remote.get(off)!.routing.status = status;
    expect(await service.routerView(away)).toMatchObject({ routing: "on", online: false, state: null });
    expect(await service.routerView(off)).toMatchObject({ domain: null, routing: "off", state: null });
    expect(status).not.toHaveBeenCalled();
  });

  it("reports needs-update for a node below the routing protocol that has a domain", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com", runnerProtocol: 2 });
    expect((await service.routerView(id)).routing).toBe("needs-update");
  });

  it("restarts the router once, remembers the answer and logs it", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com" });
    const restart = vi.fn(async () => running);
    remote.get(id)!.routing.restartRouter = restart;
    expect(await service.restartHostRouter(id, someone.toString())).toEqual(running);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(sync.lastRoutingState(id)?.state).toEqual(running);
    expect(await ProjectLogModel.findOne({ action: "ROUTER_RESTARTED" }).lean()).toMatchObject({
      details: { nodeId: id, host: (await NodeModel.findById(id).lean())!.name },
    });
  });

  it("logs a restart that failed, with its error: the router may be gone", async () => {
    const id = await makeNode({ playersDomain: "mc.example.com" });
    remote.get(id)!.routing.restartRouter = vi.fn(async () => {
      throw new Error("pull access denied for itzg/mc-router");
    });

    expect((await refusal(service.restartHostRouter(id, someone.toString()))).message).toBe(
      "pull access denied for itzg/mc-router",
    );
    const entry = await ProjectLogModel.findOne({ action: "ROUTER_RESTARTED", "details.nodeId": id }).lean();
    expect(entry).toMatchObject({
      details: { result: "failed", error: "pull access denied for itzg/mc-router", host: (await NodeModel.findById(id).lean())!.name },
    });
    expect(String(entry?.actor)).toBe(someone.toString());
  });

  it("refuses a restart where routing is off or the node is away", async () => {
    const off = await makeNode();
    expect((await refusal(service.restartHostRouter(off, someone.toString()))).code).toBe("ROUTING_OFF");
    const away = await makeNode({ playersDomain: "mc.example.com" }, false);
    expect((await refusal(service.restartHostRouter(away, someone.toString()))).code).toBe("HOST_UNREACHABLE");
  });
});

describe("the DNS check", () => {
  it("tells ok, elsewhere, unresolved and failed apart", async () => {
    // Public addresses (a documentation range is not public: see routing-dns-check.test.ts).
    dns.answers = { a: ["8.8.8.8"], aaaa: [] };
    const ok = await dnsCheck.checkDns("mc.example.com", "8.8.8.8");
    expect(ok).toMatchObject({ result: "ok", ips: ["8.8.8.8"] });
    expect(ok.name).toMatch(/^aethera-check-[0-9a-f]{8}\.mc\.example\.com$/);
    expect(dns.asked.some((q) => q.startsWith("AAAA aethera-check-"))).toBe(true);

    expect((await dnsCheck.checkDns("mc.example.com", "1.1.1.1")).result).toBe("elsewhere");
    expect((await dnsCheck.checkDns("mc.example.com", null)).result).toBe("ok");

    // A domain's answer is kept for a minute: each answer below is asked anew.
    dnsCheck.forgetDnsChecks();
    dns.answers = { any: { code: "ENOTFOUND" } };
    expect(await dnsCheck.checkDns("mc.example.com", "8.8.8.8")).toMatchObject({ result: "unresolved", ips: [] });
    dnsCheck.forgetDnsChecks();
    dns.answers = { any: { code: "ENODATA" } };
    expect((await dnsCheck.checkDns("mc.example.com", null)).result).toBe("unresolved");
    dnsCheck.forgetDnsChecks();
    dns.answers = { any: { code: "ESERVFAIL" } };
    expect((await dnsCheck.checkDns("mc.example.com", null)).result).toBe("failed");
  });
});

describe("the new audit actions", () => {
  it("are grouped under the nodes and labelled in both languages, with a visual", async () => {
    const { ACTION_GROUPS } = await import("@/lib/utils/activity-groups");
    const { activityVisual } = await import("@/lib/utils/activity-visuals");
    const { PROJECT_LOG_ACTIONS } = await import("@/lib/db/models/project-log");
    const en = (await import("@/lib/i18n/locales/en")).en;
    const de = (await import("@/lib/i18n/locales/de")).de;
    for (const [action, group] of [
      ["ROUTING_CHANGED", "node"],
      ["ROUTER_RESTARTED", "node"],
      ["SERVER_ROUTING_CHANGED", "server"],
    ] as const) {
      expect(PROJECT_LOG_ACTIONS).toContain(action);
      expect(ACTION_GROUPS.find((g) => g.key === group)?.actions).toContain(action);
      expect(activityVisual(action).Icon.displayName ?? activityVisual(action).className).not.toBe("text-muted-foreground");
      expect(en.activity.audit.actionLabels[action]).toBeTypeOf("string");
      expect(de.activity.audit.actionLabels[action]).toBeTypeOf("string");
      expect(en.activity.actions[action]).toBeTypeOf("string");
      expect(de.activity.actions[action]).toBeTypeOf("string");
    }
  });
});
