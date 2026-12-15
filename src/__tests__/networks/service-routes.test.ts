import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { HostError } from "@/host/errors";
import { saidService, saidTask, SECRET, serviceUuid } from "./cloudnet-samples";
import { json, until } from "./fake-cluster";
import { FakeServices } from "./fake-services";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type FixtureUser, type NetworkFixture } from "./fixture";

// The routes of a network's services (#59), through to what reaches CloudNet:
// who may what, that a change goes to the service it was meant for and to no
// other, what a restart and a start may destroy, and that nothing is sent
// without its entry in the network's log.

const cluster = vi.hoisted(() => ({ now: null as unknown as import("./fake-services").FakeServices }));
vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>();
  return {
    ...real,
    cloudnetRest: (nodeId: string, call: unknown) => cluster.now.rest(nodeId, call),
    cloudnetHostMetrics: (nodeId: string) => cluster.now.metrics(nodeId),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: (nodeId: string) => cluster.now.isOnline(nodeId) };
});

setUpNetworkDb();

type Handlers = Record<string, unknown>;
let routes: Record<"list" | "one" | "lifecycle" | "command" | "log", Handlers>;
let states: typeof import("@/lib/networks/network-state");
let client: typeof import("@/lib/networks/cloudnet-client");
let locks: typeof import("@/lib/networks/console.service");
let stops: typeof import("@/lib/networks/service-stops");
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let NetworkServiceModel: typeof import("@/lib/db/models/network-service").NetworkServiceModel;
let f: NetworkFixture;
let node: string;

const LOBBY = serviceUuid(5001);
const PROXY = serviceUuid(5002);
const SURVIVAL = serviceUuid(8001);

beforeAll(async () => {
  routes = {
    list: await import("@/app/api/networks/[key]/services/route"),
    one: await import("@/app/api/networks/[key]/services/[name]/route"),
    lifecycle: await import("@/app/api/networks/[key]/services/[name]/lifecycle/route"),
    command: await import("@/app/api/networks/[key]/services/[name]/command/route"),
    log: await import("@/app/api/networks/[key]/services/[name]/log/route"),
  };
  states = await import("@/lib/networks/network-state");
  client = await import("@/lib/networks/cloudnet-client");
  locks = await import("@/lib/networks/console.service");
  stops = await import("@/lib/networks/service-stops");
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ NetworkServiceModel } = await import("@/lib/db/models/network-service"));
  await NetworkServiceModel.syncIndexes();
  // One live node per network until clusters (#63).
  await mongoose.connection.db!.collection("nodes").dropIndex("network_1").catch(() => {});
});

beforeEach(async () => {
  await NetworkServiceModel.deleteMany({});
  states.forgetNetworkStates();
  client.forgetCloudnetIdentities();
  locks.forgetConsoleLocks();
  stops.forgetServiceStops();
  cluster.now = new FakeServices();
  cluster.now.services = [
    saidService("Lobby"),
    { ...saidService("Proxy", { environment: "VELOCITY", number: 2 }) },
    saidService("Survival", { isStatic: true, autoDeleteOnStop: false }),
  ];
  cluster.now.tasks = [
    saidTask("Lobby"),
    saidTask("Proxy", { processConfiguration: { environment: "VELOCITY" } }),
    saidTask("Survival", { staticServices: true, autoDeleteOnStop: false, minServiceCount: 0 }),
  ];
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "vm-a");
  cluster.now.add(node, "Node-1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  stops.forgetServiceStops();
  states.forgetNetworkStates();
});

type Answer = { status: number; body: Record<string, unknown>; cache: string | null };
async function call(route: keyof typeof routes, method: "GET" | "POST", user: FixtureUser | null, name?: string, body?: unknown, key = f.key): Promise<Answer> {
  const res = await callRoute(routes[route][method], {
    method,
    user: user && f.users[user],
    params: { key, ...(name === undefined ? {} : { name }) },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, cache: res.headers.get("cache-control") };
}
const change = (name: string, action: unknown, user: FixtureUser = "manager") => call("lifecycle", "POST", user, name, { action });
const command = (name: string, line: unknown, user: FixtureUser = "manager") => call("command", "POST", user, name, { command: line });
const entries = async () =>
  (await ProjectLogModel.find({ action: /^NETWORK_SERVICE/ }).sort({ _id: 1 }).lean()).map((e) => ({
    action: e.action,
    log: e.projectKey,
    actor: String(e.actor),
    ...(e.details as Record<string, unknown>),
  }));
const results = async () => (await entries()).map((e) => (e as { result?: string }).result);
/** The panel looks at CloudNet anew, as it does after a few seconds. */
const later = () => states.forgetNetworkStates();
const view = async (name: string) => {
  later();
  return (await call("one", "GET", "viewer", name)).body.service as Record<string, unknown> | null;
};
/** The timers only: the database's own work goes on. */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
/** The panel looks whether a stop has ended, until the log says what it must. */
async function watched(expected: (string | undefined)[]): Promise<void> {
  await vi.advanceTimersByTimeAsync(stops.STOP_POLL_MS);
  for (const end = performance.now() + 5000; performance.now() < end; ) {
    if (JSON.stringify(await results()) === JSON.stringify(expected)) return;
  }
  expect(await results()).toEqual(expected);
}
const PATCHED = (id: string, target: string) => `PATCH /api/v3/service/${id}/lifecycle?target=${target}`;
const TOLD = (id: string) => `POST /api/v3/service/${id}/command`;

describe("who may what", () => {
  it("a viewer reads the list and a service, and can open no console and change nothing", async () => {
    const list = await call("list", "GET", "viewer");
    expect(list.status).toBe(200);
    expect((list.body.services as { name: string }[]).map((s) => s.name)).toEqual(["Lobby-1", "Proxy-2", "Survival-1"]);
    expect(JSON.stringify(list.body)).not.toContain(SECRET);
    expect((await call("one", "GET", "viewer", "Lobby-1")).body.service).toMatchObject({ name: "Lobby-1", autoDelete: true });
    cluster.now.asked.length = 0;
    for (const answer of [
      await call("log", "GET", "viewer", "Lobby-1"),
      await command("Lobby-1", "list", "viewer"),
      await change("Lobby-1", "stop", "viewer"),
    ]) {
      expect(answer).toMatchObject({ status: 403, body: { code: "NETWORK_FORBIDDEN" } });
    }
    expect(cluster.now.asked).toEqual([]);
    expect(await entries()).toEqual([]);
  });

  it("the services' ports are told to who may start and stop them, in the list and for one; to a viewer in neither", async () => {
    const ports = async (user: FixtureUser) => {
      const list = (await call("list", "GET", user)).body.services as { port: number | null }[];
      const one = (await call("one", "GET", user, "Lobby-1")).body.service as { port: number | null };
      return [...list.map((s) => s.port), one.port];
    };
    expect(await ports("viewer")).toEqual([null, null, null, null]);
    const told = await ports("manager");
    expect(told).toHaveLength(4);
    for (const port of told) expect(port).toEqual(expect.any(Number));
  });

  it("who is not in the network finds none, a superadmin of the panel neither, and nobody without a login", async () => {
    for (const [user, status] of [["outsider", 404], ["superadmin", 404], [null, 401]] as const) {
      for (const answer of [
        await call("list", "GET", user),
        await call("one", "GET", user, "Lobby-1"),
        await call("log", "GET", user, "Lobby-1"),
        await call("command", "POST", user, "Lobby-1", { command: "list" }),
        await call("lifecycle", "POST", user, "Lobby-1", { action: "stop" }),
      ]) {
        expect(answer.status).toBe(status);
      }
    }
    expect(cluster.now.asked).toEqual([]);
  });

  it("a service of another network is none here", async () => {
    const other = await networkFixture();
    await NetworkModel.updateOne({ _id: other.id }, { $set: { owner: new mongoose.Types.ObjectId(f.users.manager) } });
    const theirs = await activeCloudnetNode(other.id, "vm-other");
    // Their own CloudNet has no service of that name.
    const mine = cluster.now;
    const empty = new FakeServices();
    empty.services = [];
    empty.add(theirs, "Node-1");
    mine.online.add(theirs);
    const rest = mine.rest;
    mine.rest = (nodeId, input) => (nodeId === theirs ? empty.rest(nodeId, input) : rest(nodeId, input));
    for (const answer of [
      await call("log", "GET", "manager", "Lobby-1", undefined, other.key),
      await call("command", "POST", "manager", "Lobby-1", { command: "list" }, other.key),
      await call("lifecycle", "POST", "manager", "Lobby-1", { action: "stop" }, other.key),
    ]) {
      expect(answer).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
    }
    expect((await call("one", "GET", "manager", "Lobby-1", undefined, other.key)).body.service).toBeNull();
    expect(mine.changes).toEqual([]);
  });

  it("takes a service's name in its checked form only", async () => {
    for (const name of ["..", "../Lobby-1", "Lobby-1/command", "Lobby-1%2Fcommand", "%", LOBBY + "/", "", "Lobby 1"]) {
      for (const answer of [
        await call("one", "GET", "manager", name),
        await call("log", "GET", "manager", name),
        await command(name, "list"),
        await change(name, "stop"),
      ]) {
        expect(answer, name).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
      }
    }
    expect(cluster.now.changes).toEqual([]);
  });
});

describe("start, stop and restart", () => {
  it.each([
    ["Lobby-1", LOBBY, "stop"],
    ["Proxy-2", PROXY, "shutdown"],
    ["Survival-1", SURVIVAL, "stop"],
  ])("stop %s with its own command, so that it can save and CloudNet goes on answering", async (name, id, word) => {
    expect(await change(name, "stop")).toEqual({ status: 200, body: { outcome: "stopping", name }, cache: "no-store" });
    expect(cluster.now.changes).toEqual([TOLD(id)]);
    expect(cluster.now.written).toEqual([[id, word]]);
  });

  it("say that it stops until it has, with one entry that is marked then", async () => {
    fakeTimers();
    await change("Survival-1", "stop");
    expect(await entries()).toEqual([
      {
        action: "NETWORK_SERVICE_STOPPED",
        log: `_network:${f.id}`,
        actor: f.users.manager,
        networkId: f.id,
        networkKey: f.key,
        networkName: "Lobby net",
        service: "Survival-1",
        task: "Survival",
        static: true,
        nodeId: node,
        nodeName: "vm-a",
        result: "requested",
      },
    ]);
    // CloudNet itself still says that it runs.
    await vi.advanceTimersByTimeAsync(30 * stops.STOP_POLL_MS);
    expect(await view("Survival-1")).toMatchObject({ phase: "running", stopping: { restart: false, forced: false } });
    expect(await results()).toEqual(["requested"]);
    cluster.now.letStop();
    await watched([undefined]);
    expect(await view("Survival-1")).toMatchObject({ phase: "stopped", stopping: null });
    expect(cluster.now.changes).toEqual([TOLD(SURVIVAL)]);
  });

  it("know the end of a rotating one by its being gone", async () => {
    fakeTimers();
    await change("Lobby-1", "stop");
    cluster.now.letStop();
    await watched([undefined]);
    expect(await view("Lobby-1")).toBeNull();
  });

  it("know the end of one that CloudNet started again at once by its new start", async () => {
    fakeTimers();
    await change("Survival-1", "stop");
    Object.assign(cluster.now.services[2], { connectedTime: 1_797_000_077_000 });
    await watched([undefined]);
    expect((await view("Survival-1"))?.stopping).toBeNull();
  });

  it("restart by that stop, and a start once it has ended, in one entry", async () => {
    fakeTimers();
    expect(await change("Survival-1", "restart")).toMatchObject({ status: 200, body: { outcome: "stopping" } });
    expect(await view("Survival-1")).toMatchObject({ stopping: { restart: true, forced: false } });
    await vi.advanceTimersByTimeAsync(5 * stops.STOP_POLL_MS);
    expect(cluster.now.changes).toEqual([TOLD(SURVIVAL)]);
    cluster.now.letStop();
    await watched([undefined]);
    expect(cluster.now.changes).toEqual([TOLD(SURVIVAL), PATCHED(SURVIVAL, "start")]);
    expect(await view("Survival-1")).toMatchObject({ listed: true, phase: "running" });
    expect(await entries()).toMatchObject([{ action: "NETWORK_SERVICE_RESTARTED", service: "Survival-1" }]);
  });

  it("start it again also when CloudNet is away just then", async () => {
    fakeTimers();
    await change("Survival-1", "restart");
    cluster.now.letStop();
    cluster.now.down.add(node);
    const before = cluster.now.asked.length;
    await vi.advanceTimersByTimeAsync(stops.STOP_POLL_MS);
    await until(() => cluster.now.asked.length > before, "the look");
    await new Promise((resolve) => setImmediate(resolve));
    cluster.now.down.clear();
    await watched([undefined]);
    expect(cluster.now.changes).toEqual([TOLD(SURVIVAL), PATCHED(SURVIVAL, "start")]);
  });

  it("wait for an end ten minutes, and then say that nobody knows it", async () => {
    fakeTimers();
    await change("Survival-1", "stop");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + stops.STOP_WAIT_MS);
    await watched(["unknown"]);
    expect((await view("Survival-1"))?.stopping).toBeNull();
  });

  it("take no second stop, start or restart while it stops, but one by force, with an entry of its own", async () => {
    await change("Survival-1", "stop");
    for (const action of ["stop", "start", "restart"]) {
      expect(await change("Survival-1", action), action).toMatchObject({ status: 409, body: { code: "SERVICE_STOPPING" } });
    }
    expect(cluster.now.changes).toEqual([TOLD(SURVIVAL)]);
    expect(await change("Survival-1", "force", "admin")).toMatchObject({ status: 200, body: { outcome: "done", name: "Survival-1" } });
    expect(cluster.now.changes).toEqual([TOLD(SURVIVAL), PATCHED(SURVIVAL, "stop")]);
    expect(await entries()).toMatchObject([
      { action: "NETWORK_SERVICE_STOPPED", actor: f.users.manager },
      { action: "NETWORK_SERVICE_STOPPED", actor: f.users.admin, forced: true },
    ]);
    expect(await results()).toEqual([undefined, undefined]);
    expect(await view("Survival-1")).toMatchObject({ phase: "stopped", stopping: null });
  });

  it("take no stop, start or restart of one that ends without the panel's word, but one by force", async () => {
    const survival = cluster.now.services[2] as { connectedTime: number };
    survival.connectedTime = -1;
    // As if the panel had told it to: its page offers force alone.
    expect(await view("Survival-1")).toMatchObject({ phase: "stopping", stopping: { restart: false, forced: false } });
    for (const action of ["stop", "start", "restart"]) {
      expect(await change("Survival-1", action), action).toMatchObject({ status: 409, body: { code: "SERVICE_STOPPING" } });
    }
    expect(cluster.now.changes).toEqual([]);
    expect(await change("Survival-1", "force")).toMatchObject({ status: 200, body: { outcome: "done", name: "Survival-1" } });
    expect(cluster.now.changes).toEqual([PATCHED(SURVIVAL, "stop")]);
  });

  it("still start it again when a restart is ended by force", async () => {
    await change("Survival-1", "restart");
    expect((await change("Survival-1", "force")).status).toBe(200);
    expect(cluster.now.changes).toEqual([TOLD(SURVIVAL), PATCHED(SURVIVAL, "stop"), PATCHED(SURVIVAL, "start")]);
    expect(await results()).toEqual([undefined, undefined]);
  });

  it("take a stop by force that CloudNet does not answer in time for one under way: the state says when it has ended", async () => {
    fakeTimers();
    cluster.now.instead.set(`/api/v3/service/${SURVIVAL}/lifecycle`, () => {
      throw new HostError("CLOUDNET_UNREACHABLE", "CloudNet's REST API did not answer in time");
    });
    expect(await change("Survival-1", "force")).toMatchObject({ status: 200, body: { outcome: "stopping" } });
    expect(await view("Survival-1")).toMatchObject({ stopping: { restart: false, forced: true } });
    expect(await results()).toEqual(["requested"]);
    Object.assign(cluster.now.services[2], { lifeCycle: "PREPARED", connectedTime: -1, processSnapshot: { pid: -1 } });
    await watched([undefined]);
  });

  it("ask for force where there is no command to stop it: it still starts, or the panel does not know it", async () => {
    cluster.now.services = [
      saidService("Lobby", { lifeCycle: "RUNNING", connectedTime: -1, pid: -1, properties: {} }),
      saidService("Survival", { isStatic: true, autoDeleteOnStop: false, environment: "MINESTOM" }),
    ];
    for (const [name, action] of [["Lobby-1", "stop"], ["Survival-1", "stop"], ["Survival-1", "restart"]] as const) {
      expect(await change(name, action), name).toMatchObject({ status: 409, body: { code: "SERVICE_NO_STOP_COMMAND" } });
    }
    expect(cluster.now.changes).toEqual([]);
    expect(await entries()).toEqual([]);
    expect(await change("Lobby-1", "force")).toMatchObject({ status: 200, body: { outcome: "done" } });
    expect(cluster.now.changes).toEqual([PATCHED(LOBBY, "stop")]);
  });

  it("stop nothing that does not run", async () => {
    cluster.now.services = [saidService("Survival", { isStatic: true, autoDeleteOnStop: false, lifeCycle: "PREPARED", connectedTime: -1, pid: -1 })];
    for (const action of ["stop", "restart", "force"]) {
      expect(await change("Survival-1", action), action).toMatchObject({ status: 409, body: { code: "SERVICE_NOT_RUNNING" } });
    }
    expect(cluster.now.changes).toEqual([]);
  });

  it("send no start to one that was started already, and write none in the log", async () => {
    expect(await change("Lobby-1", "start")).toMatchObject({ status: 200, body: { outcome: "already", name: "Lobby-1" } });
    // Its server still comes up.
    cluster.now.services = [saidService("Lobby", { connectedTime: -1, pid: -1, properties: {} })];
    later();
    expect(await change("Lobby-1", "start")).toMatchObject({ status: 200, body: { outcome: "already" } });
    expect(cluster.now.changes).toEqual([]);
    expect(await entries()).toEqual([]);
    // One that CloudNet has only made does take it.
    cluster.now.services = [saidService("Lobby", { lifeCycle: "PREPARED", connectedTime: -1, pid: -1 })];
    later();
    expect(await change("Lobby-1", "start")).toMatchObject({ status: 200, body: { outcome: "done" } });
    expect(await entries()).toMatchObject([{ action: "NETWORK_SERVICE_STARTED", service: "Lobby-1" }]);
  });

  it("are seen by the next look, however new the state the panel has", async () => {
    const [survival] = cluster.now.services.slice(2);
    Object.assign(survival, { lifeCycle: "PREPARED", connectedTime: -1, processSnapshot: { pid: -1 } });
    expect(await view("Survival-1")).toMatchObject({ phase: "stopped" });
    expect((await change("Survival-1", "start")).status).toBe(200);
    expect((await call("one", "GET", "viewer", "Survival-1")).body.service).toMatchObject({ phase: "running" });
  });

  it("are refused above so many in a minute, all of them together, with nothing sent and no entry", async () => {
    for (let i = 0; i < locks.CONSOLE_COMMANDS_PER_MINUTE; i++) locks.assertWithinChangeLimit(f.id, f.users.manager);
    for (const action of ["start", "stop", "restart", "force"]) {
      expect(await change("Survival-1", action)).toMatchObject({ status: 429, body: { code: "ACTION_LIMIT" } });
    }
    expect(cluster.now.changes).toEqual([]);
    expect(await entries()).toEqual([]);
    // Another user has their own, and a command its own count.
    expect((await change("Survival-1", "stop", "admin")).status).toBe(200);
    expect((await command("Lobby-1", "list")).status).toBe(200);
  });

  it("take no other word for a change", async () => {
    for (const action of ["delete", "deleteFiles", "STOP", "", null, ["stop"], undefined]) {
      expect(await change("Lobby-1", action)).toMatchObject({ status: 400, body: { code: "ACTION_INVALID" } });
    }
    expect((await call("lifecycle", "POST", "manager", "Lobby-1", "[]")).status).toBe(400);
    expect(cluster.now.changes).toEqual([]);
  });

  it("never restart a service that CloudNet deletes when it stops: it would be gone", async () => {
    // A static one too, with what `tasks create` makes by default.
    cluster.now.services = [...cluster.now.services, saidService("Farm", { isStatic: true, autoDeleteOnStop: true })];
    for (const name of ["Lobby-1", "Proxy-2", "Farm-1"]) {
      expect(await change(name, "restart"), name).toMatchObject({ status: 409, body: { code: "SERVICE_NO_RESTART" } });
    }
    expect(cluster.now.changes).toEqual([]);
    expect(await entries()).toEqual([]);
  });

  it("look at that flag on CloudNet right before, not at what the panel knew", async () => {
    await call("list", "GET", "manager");
    // Made anew under the same name since: the state, a few seconds old, still has the old one.
    cluster.now.services = [saidService("Survival", { isStatic: true, autoDeleteOnStop: true })];
    expect(await change("Survival-1", "restart")).toMatchObject({ status: 409, body: { code: "SERVICE_NO_RESTART" } });
    expect(cluster.now.changes).toEqual([]);
  });

  it("never reach the successor of the service that was meant", async () => {
    await call("list", "GET", "manager");
    const next = saidService("Lobby") as { configuration: { serviceId: { uniqueId: string } } };
    next.configuration.serviceId.uniqueId = serviceUuid(77);
    cluster.now.services = [next as never];
    expect(await change("Lobby-1", "stop")).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
    expect(await command("Lobby-1", "stop")).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
    expect(cluster.now.changes).toEqual([]);
  });

  it("leave the successor of a rotating one alone that the page did not show, and take a static one by its name", async () => {
    for (const [route, body] of [["lifecycle", { action: "stop" }], ["command", { command: "list" }]] as const) {
      for (const run of [serviceUuid(1), "", null, 7, { $ne: null }]) {
        const answer = await call(route, "POST", "manager", "Lobby-1", { ...body, run });
        expect(answer, JSON.stringify(run)).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
      }
    }
    expect(cluster.now.changes).toEqual([]);
    expect((await call("command", "POST", "manager", "Lobby-1", { command: "list", run: LOBBY })).status).toBe(200);
    // Made anew after a restart of the node, it is the same server.
    expect((await call("lifecycle", "POST", "manager", "Survival-1", { action: "stop", run: serviceUuid(1) })).status).toBe(200);
  });

  it("send nothing when the entry cannot be written, and nothing when the right is gone by then", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ProjectLogModel, "create").mockRejectedValueOnce(new Error("no database"));
    expect((await change("Lobby-1", "stop")).status).toBe(500);
    expect(cluster.now.changes).toEqual([]);
    // Taken out of the network while CloudNet was asked about the service.
    cluster.now.instead.set(`/api/v3/service/${LOBBY}`, async () => {
      await NetworkModel.updateOne({ _id: f.id }, { $pull: { members: { userId: new mongoose.Types.ObjectId(f.users.manager) } } });
      return json(cluster.now.services[0]);
    });
    expect(await change("Lobby-1", "stop")).toMatchObject({ status: 404, body: { code: "NETWORK_NOT_FOUND" } });
    expect(cluster.now.changes).toEqual([]);
    expect((await entries()).map((e) => [e.action, (e as { result?: string }).result])).toEqual([["NETWORK_SERVICE_STOPPED", "refused"]]);
  });

  it("change a service once at a time", async () => {
    let second: Answer | undefined;
    cluster.now.beforeChange = async () => {
      second = await change("Survival-1", "stop", "admin");
    };
    expect((await change("Survival-1", "stop")).status).toBe(200);
    expect(second).toMatchObject({ status: 409, body: { code: "SERVICE_BUSY" } });
  });

  it("tell an end nobody knows as such, do not send it again, and let the user", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    cluster.now.beforeChange = () => {
      throw new HostError("CLOUDNET_UNREACHABLE", "CloudNet's REST API did not answer in time");
    };
    expect(await change("Survival-1", "stop")).toMatchObject({ status: 200, body: { outcome: "unknown", name: "Survival-1" } });
    expect(cluster.now.changes).toHaveLength(1);
    expect(await results()).toEqual(["unknown"]);
    cluster.now.beforeChange = () => {};
    expect(await change("Survival-1", "stop")).toMatchObject({ status: 200, body: { outcome: "stopping" } });
  });

  it("say why nothing was done: no node, an older runner, an error of CloudNet's", async () => {
    for (const action of ["stop", "force"]) {
      cluster.now.beforeChange = () => {
        throw new HostError("PATH_REFUSED", "The relay does not take this path");
      };
      expect(await change("Survival-1", action)).toMatchObject({ status: 409, body: { code: "RUNNER_TOO_OLD" } });
      cluster.now.beforeChange = () => {};
      for (const what of ["lifecycle", "command"]) {
        cluster.now.instead.set(`/api/v3/service/${SURVIVAL}/${what}`, () => json({ title: "Invalid" }, 400));
      }
      expect(await change("Survival-1", action)).toMatchObject({ status: 502, body: { code: "CLOUDNET_ANSWER" } });
      cluster.now.instead.clear();
    }
    expect(await results()).toEqual(["refused", "refused", "refused", "refused"]);
    expect((await view("Survival-1"))?.stopping).toBeNull();
    cluster.now.online.clear();
    later();
    expect(await change("Survival-1", "stop")).toMatchObject({ status: 503, body: { code: "HOST_UNREACHABLE" } });
  });
});

describe("a static service CloudNet does not know now", () => {
  /** CloudNet's list after a restart of its node: empty. */
  const forget = async () => {
    await call("list", "GET", "manager");
    cluster.now.services = [];
    later();
  };

  it("is in the list as stopped, and a start makes it again under its own name", async () => {
    await forget();
    const list = (await call("list", "GET", "viewer")).body.services;
    expect(list).toMatchObject([{ name: "Survival-1", listed: false, phase: "stopped", next: "Survival-1" }]);
    expect(await change("Survival-1", "start")).toMatchObject({ status: 200, body: { outcome: "done", name: "Survival-1" } });
    expect(cluster.now.changes).toEqual(["POST /api/v3/service/create/taskName"]);
    expect(await entries()).toMatchObject([{ action: "NETWORK_SERVICE_STARTED", service: "Survival-1", static: true, created: true, nodeId: node }]);
    later();
    expect((await call("one", "GET", "viewer", "Survival-1")).body.service).toMatchObject({ listed: true, static: true });
  });

  it("is started by a second word when CloudNet makes it and leaves it there", async () => {
    await forget();
    cluster.now.leavesNew = true;
    expect(await change("Survival-1", "start")).toMatchObject({ status: 200, body: { outcome: "done", name: "Survival-1" } });
    expect(cluster.now.changes).toEqual(["POST /api/v3/service/create/taskName", expect.stringMatching(/lifecycle\?target=start$/)]);
    // It comes up: without that word it would be there as stopped.
    expect((await call("one", "GET", "viewer", "Survival-1")).body.service).toMatchObject({ listed: true, phase: "starting" });
    expect(await entries()).toHaveLength(1);
  });

  it("is not stopped, restarted or given a command", async () => {
    await forget();
    for (const answer of [await change("Survival-1", "stop"), await change("Survival-1", "restart"), await command("Survival-1", "list")]) {
      expect(answer).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
    }
    expect(cluster.now.changes).toEqual([]);
  });

  it("is not started while CloudNet would make another one first: that one would be empty", async () => {
    cluster.now.services = [...cluster.now.services, saidService("Survival", { number: 2, isStatic: true, autoDeleteOnStop: false })];
    await forget();
    expect((await call("one", "GET", "viewer", "Survival-2")).body.service).toMatchObject({ next: "Survival-1" });
    expect(await change("Survival-2", "start")).toMatchObject({ status: 409, body: { code: "SERVICE_NOT_NEXT" } });
    expect(cluster.now.changes).toEqual([]);
    // With the first one there, it is the second's turn.
    expect((await change("Survival-1", "start")).status).toBe(200);
    later();
    expect((await call("one", "GET", "viewer", "Survival-2")).body.service).toMatchObject({ next: "Survival-2" });
    expect(await change("Survival-2", "start")).toMatchObject({ status: 200, body: { name: "Survival-2" } });
  });

  it("is not started while CloudNet may put it on a node without its files", async () => {
    const other = await activeCloudnetNode(f.id, "vm-b");
    cluster.now.add(other, "Node-2");
    await forget();
    expect(await change("Survival-1", "start")).toMatchObject({ status: 409, body: { code: "SERVICE_OTHER_NODE" } });
    cluster.now.tasks = [saidTask("Survival", { staticServices: true, associatedNodes: ["Node-2"] })];
    expect(await change("Survival-1", "start")).toMatchObject({ status: 409, body: { code: "SERVICE_OTHER_NODE" } });
    expect(cluster.now.changes).toEqual([]);
    cluster.now.tasks = [saidTask("Survival", { staticServices: true, associatedNodes: ["Node-1"] })];
    expect((await change("Survival-1", "start")).status).toBe(200);
  });

  it("is not started while its node is away, though another one answers", async () => {
    const other = await activeCloudnetNode(f.id, "vm-b");
    cluster.now.add(other, "Node-2");
    await forget();
    cluster.now.online.delete(node);
    expect(await change("Survival-1", "start")).toMatchObject({ status: 409, body: { code: "NODE_OFFLINE" } });
    expect(cluster.now.changes).toEqual([]);
  });

  it("is started in place when CloudNet made it again meanwhile, and not twice", async () => {
    await forget();
    await call("list", "GET", "manager");
    cluster.now.services = [saidService("Survival", { isStatic: true, autoDeleteOnStop: false, lifeCycle: "PREPARED", pid: -1, connectedTime: -1 })];
    expect((await change("Survival-1", "start")).status).toBe(200);
    expect(cluster.now.changes).toEqual([`PATCH /api/v3/service/${SURVIVAL}/lifecycle?target=start`]);
  });

  it("says when CloudNet started none, and is gone with its game mode", async () => {
    await forget();
    cluster.now.instead.set("/api/v3/service/create/taskName", () => json({ state: "FAILED", creationId: "x", serviceInfo: null }, 201));
    expect(await change("Survival-1", "start")).toMatchObject({ status: 409, body: { code: "SERVICE_NOT_STARTED" } });
    expect((await entries()).map((e) => (e as { result?: string }).result)).toEqual(["refused"]);
    cluster.now.tasks = [saidTask("Survival")];
    expect(await change("Survival-1", "start")).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
  });

  it("a rotating one of which the panel kept nothing cannot be started", async () => {
    await forget();
    expect(await change("Lobby-1", "start")).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
    expect(cluster.now.changes).toEqual([]);
  });
});

describe("a command for a service", () => {
  it.each([["Lobby-1", LOBBY], ["Proxy-2", PROXY], ["Survival-1", SURVIVAL]])("goes to %s's own console, and is logged in full", async (name, id) => {
    expect(await command(name, "say <b>hi</b>")).toEqual({ status: 200, body: { outcome: "sent" }, cache: "no-store" });
    expect(cluster.now.written).toEqual([[id, "say <b>hi</b>"]]);
    // The node's console is not asked for anything.
    expect(cluster.now.asked.filter((one) => /\/cluster\/.*command/.test(one))).toEqual([]);
    expect(await entries()).toMatchObject([
      { action: "NETWORK_SERVICE_COMMAND", service: name, command: "say <b>hi</b>", outcome: "requested", log: `_network:${f.id}`, nodeId: node },
    ]);
  });

  it.each(["say hi\nop Steve", "say hi\r\nop Steve", "list\u2028op Steve", "li\u0000st"])("of more than one plain line (%j) is refused, and the attempt logged", async (line) => {
    expect(await command("Lobby-1", line)).toMatchObject({ status: 400, body: { code: "COMMAND_REFUSED", reason: "lines" } });
    expect(cluster.now.changes).toEqual([]);
    expect(await entries()).toMatchObject([{ command: line, outcome: "refused", reason: "lines" }]);
  });

  it.each(["cloudnet tasks list", "/cloud rest user create x", "CLOUDNET stop"])(
    "that a proxy would run on the node (%j) is refused, for the network's owner as well",
    async (line) => {
      for (const user of ["manager", "owner"] as const) {
        expect(await command("Proxy-2", line, user)).toMatchObject({ status: 400, body: { code: "COMMAND_REFUSED", reason: "cloudnet" } });
      }
      expect(cluster.now.changes).toEqual([]);
      expect(await entries()).toMatchObject([{ outcome: "refused", reason: "cloudnet" }, { outcome: "refused", reason: "cloudnet" }]);
    },
  );

  it("that is none leaves no entry", async () => {
    for (const line of ["", "   ", "x".repeat(1025), 7, null, undefined]) {
      expect(await command("Lobby-1", line)).toMatchObject({ status: 400, body: { code: "COMMAND_INVALID" } });
    }
    expect(await entries()).toEqual([]);
  });

  it("is refused while the service does not run: CloudNet would say it was taken, and nobody reads it", async () => {
    const ended = { lifeCycle: "PREPARED", connectedTime: -1, pid: -1 };
    for (const [name, over] of [["Survival-1", { ...ended, isStatic: true, autoDeleteOnStop: false }], ["Lobby-1", ended]] as const) {
      cluster.now.services = [saidService(name.split("-")[0], over)];
      later();
      expect(await command(name, "list"), name).toMatchObject({ status: 409, body: { code: "SERVICE_NOT_RUNNING" } });
    }
    expect(cluster.now.written).toEqual([]);
    expect(await entries()).toMatchObject([{ outcome: "refused", reason: "stopped" }, { outcome: "refused", reason: "stopped" }]);
  });

  it("is sent only with its entry, and only while the user still may", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ProjectLogModel, "create").mockRejectedValueOnce(new Error("no database"));
    expect((await command("Lobby-1", "list")).status).toBe(500);
    cluster.now.instead.set(`/api/v3/service/${LOBBY}`, async () => {
      await NetworkModel.updateOne({ _id: f.id, "members.role": "manager" }, { $set: { "members.$.role": "viewer" } });
      return json(cluster.now.services[0]);
    });
    expect(await command("Lobby-1", "list")).toMatchObject({ status: 403, body: { code: "NETWORK_FORBIDDEN" } });
    expect(cluster.now.changes).toEqual([]);
    expect(await entries()).toMatchObject([{ command: "list", outcome: "refused", reason: "access" }]);
  });

  it("shares the limit of a minute with the node's console", async () => {
    for (let i = 0; i < locks.CONSOLE_COMMANDS_PER_MINUTE; i++) locks.withinLimit(`${f.id}:${f.users.manager}`);
    expect(await command("Lobby-1", "list")).toMatchObject({ status: 429, body: { code: "COMMAND_LIMIT" } });
    expect((await command("Lobby-1", "list", "admin")).status).toBe(200);
  });
});

describe("a service's log", () => {
  it.each([["Lobby-1", LOBBY], ["Proxy-2", PROXY], ["Survival-1", SURVIVAL]])("is the last lines of %s, as plain text", async (name, id) => {
    cluster.now.lines.set(id, ["[INFO]: \u001b[31mred\u001b[0m", "\u202Eevil", "<b>x</b>"]);
    const answer = await call("log", "GET", "manager", name);
    expect(answer).toMatchObject({ status: 200, cache: "no-store" });
    const lines = answer.body.lines as string[];
    expect(lines[0]).toBe("[INFO]: red");
    expect(lines[1]).not.toContain("\u202E");
    expect(lines[2]).toBe("<b>x</b>");
  });

  it("is capped, and is none of a service that ended", async () => {
    cluster.now.lines.set(LOBBY, Array.from({ length: 5000 }, (_, i) => `${i}`));
    expect((await call("log", "GET", "manager", "Lobby-1")).body.lines).toHaveLength(512);
    cluster.now.services = [];
    expect(await call("log", "GET", "manager", "Lobby-1")).toMatchObject({ status: 404, body: { code: "SERVICE_GONE" } });
  });
});
