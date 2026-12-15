import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { saidService, saidTask, serviceUuid } from "./cloudnet-samples";
import { until } from "./fake-cluster";
import { FakeServices } from "./fake-services";
import { activeCloudnetNode, callRoute, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// GET /api/networks/<key>/services/<name>/stream: the live log of one
// service, asked for once for everyone who watches it and never twice at
// once, for those with network.console there and for as long as they have it;
// it ends for good with the service.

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

let GET: typeof import("@/app/api/networks/[key]/services/[name]/stream/route").GET;
let feed: typeof import("@/lib/networks/console-feed");
let states: typeof import("@/lib/networks/network-state");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let f: NetworkFixture;
let node: string;
const open: AbortController[] = [];

const LOBBY = serviceUuid(5001);
const SURVIVAL = serviceUuid(8001);

beforeAll(async () => {
  ({ GET } = await import("@/app/api/networks/[key]/services/[name]/stream/route"));
  feed = await import("@/lib/networks/console-feed");
  states = await import("@/lib/networks/network-state");
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  await mongoose.connection.db!.collection("nodes").dropIndex("network_1").catch(() => {});
});
beforeEach(async () => {
  feed.forgetConsoleFeeds();
  states.forgetNetworkStates();
  cluster.now = new FakeServices();
  cluster.now.services = [saidService("Lobby"), saidService("Survival", { isStatic: true, autoDeleteOnStop: false })];
  cluster.now.tasks = [saidTask("Lobby"), saidTask("Survival", { staticServices: true, autoDeleteOnStop: false })];
  cluster.now.lines.set(LOBBY, ["<b>hello</b>"]);
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "vm-a");
  cluster.now.add(node, "Node-1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const one of open.splice(0)) one.abort();
  feed.forgetConsoleFeeds();
  states.forgetNetworkStates();
});

const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
const urlOf = (name: string, run?: string) => `/api/networks/${f.key}/services/${name}/stream${run === undefined ? "" : `?run=${run}`}`;
const asked = (id = LOBBY) => cluster.now.asked.filter((one) => one.endsWith(`${id}/logLines`)).length;

async function watch(user: string, name = "Lobby-1", run?: string) {
  const gone = new AbortController();
  open.push(gone);
  const req = new NextRequest(`http://localhost:3000${urlOf(name, run)}`, { headers: { cookie: await cookieFor(user) }, signal: gone.signal });
  const res = await GET(req, { params: Promise.resolve({ key: f.key, name }) });
  const state = { res, text: "", done: false, gone };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      state.text += decoder.decode(value, { stream: true });
    }
    state.done = true;
  })().catch(() => (state.done = true));
  return state;
}
const snapshot = (s: { text: string }) => until(() => s.text.includes("event: snapshot"), "the snapshot");

describe("the live log of a service", () => {
  it("is for those with network.console, and of this network's services only", async () => {
    const get = (user: string | null, name = "Lobby-1", run?: string) =>
      callRoute(GET, { method: "GET", user, params: { key: f.key, name }, url: urlOf(name, run) });
    expect((await get(f.users.viewer)).status).toBe(403);
    expect((await get(f.users.outsider)).status).toBe(404);
    expect((await get(f.users.superadmin)).status).toBe(404);
    expect((await get(null)).status).toBe(401);
    for (const [name, run] of [["Lobby-9"], ["..%2FLobby-1"], ["Lobby-1", serviceUuid(1)]] as const) {
      const res = await get(f.users.manager, name, run);
      expect([res.status, (await res.json()).code]).toEqual([404, "SERVICE_GONE"]);
    }
    expect(asked()).toBe(0);
  });

  it("is the last lines, then what is new, as plain text, through a connection nobody buffers", async () => {
    fakeTimers();
    const stream = await watch(f.users.manager, "Lobby-1", LOBBY);
    expect(stream.res.headers.get("content-type")).toContain("text/event-stream");
    expect(stream.res.headers.get("cache-control")).toContain("no-transform");
    await snapshot(stream);
    expect(stream.text).toContain('event: snapshot\ndata: {"lines":["<b>hello</b>"]}\n\n');
    cluster.now.lines.set(LOBBY, ["<b>hello</b>", "\u001b[31mred\u001b[0m"]);
    await vi.advanceTimersByTimeAsync(feed.CONSOLE_POLL_MS);
    await until(() => stream.text.includes("event: lines"), "the new line");
    expect(stream.text).toContain('event: lines\ndata: {"lines":["red"],"gap":false}\n\n');
  });

  it("is asked for once for everyone who watches, one question at a time, and not at all when nobody does", async () => {
    let let_go = () => {};
    cluster.now.instead.set(`/api/v3/service/${LOBBY}/logLines`, async () => {
      await new Promise<void>((resolve) => (let_go = resolve));
      return { status: 200, contentType: "application/json", body: '{"lines":["x"]}' };
    });
    fakeTimers();
    const streams = [await watch(f.users.manager), await watch(f.users.admin), await watch(f.users.owner)];
    await until(() => asked() === 1, "the question");
    // CloudNet is busy with a stop, and answers nobody for a while: no second question is put behind the first.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked()).toBe(1);
    let_go();
    await Promise.all(streams.map(snapshot));
    for (const one of streams) one.gone.abort();
    await until(() => streams.every((one) => one.done), "the end");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked()).toBe(1);
  });

  it("ends for good when the service has ended", async () => {
    fakeTimers();
    const stream = await watch(f.users.manager);
    await snapshot(stream);
    cluster.now.services = [];
    await vi.advanceTimersByTimeAsync(feed.CONSOLE_POLL_MS);
    await until(() => stream.done, "the end");
    expect(stream.text).toContain('event: end\ndata: {"reason":"gone"}');
  });

  it("goes on through a stop and a start of a service that CloudNet keeps", async () => {
    cluster.now.lines.set(SURVIVAL, ["up"]);
    fakeTimers();
    const stream = await watch(f.users.manager, "Survival-1");
    await snapshot(stream);
    Object.assign(cluster.now.services[1], { lifeCycle: "PREPARED", connectedTime: -1 });
    cluster.now.lines.set(SURVIVAL, ["up", "stopped"]);
    await vi.advanceTimersByTimeAsync(feed.CONSOLE_POLL_MS);
    await until(() => stream.text.includes('"stopped"'), "the last line");
    expect(stream.done).toBe(false);
  });

  it("says when it cannot be read, and is asked for through another node of the cluster then", async () => {
    const other = await activeCloudnetNode(f.id, "vm-b");
    cluster.now.add(other, "Node-2");
    fakeTimers();
    const stream = await watch(f.users.manager);
    await snapshot(stream);
    cluster.now.online.delete(node);
    states.forgetNetworkStates();
    await vi.advanceTimersByTimeAsync(feed.CONSOLE_POLL_MS);
    await until(() => stream.text.includes('"reachable":false,"code":"HOST_UNREACHABLE"'), "the state");
    await vi.advanceTimersByTimeAsync(feed.CONSOLE_RETRY_MS);
    await until(() => stream.text.includes('"reachable":true'), "the other node");
    expect(cluster.now.asked.some((one) => one === `${other} /api/v3/service/${LOBBY}/logLines`)).toBe(true);
  });

  it("ends within 30 s when the right is gone", async () => {
    fakeTimers();
    const stream = await watch(f.users.manager);
    await snapshot(stream);
    await NetworkModel.updateOne({ _id: f.id, "members.role": "manager" }, { $set: { "members.$.role": "viewer" } });
    await vi.advanceTimersByTimeAsync(feed.CONSOLE_RECHECK_MS);
    await until(() => stream.done, "the end");
    expect(stream.text).toContain('event: end\ndata: {"reason":"access"}');
  });

  it("ends when the login it was opened with does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stream = await watch(f.users.manager);
    await snapshot(stream);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await until(() => stream.done, "the end");
    expect(stream.text).toContain('event: end\ndata: {"reason":"login"}');
  });

  it("is open ten times for a user at most, for each service on its own", async () => {
    const streams: Awaited<ReturnType<typeof watch>>[] = [];
    for (let i = 0; i < 11; i++) streams.push(await watch(f.users.manager));
    const beside = await watch(f.users.manager, "Survival-1");
    await until(() => streams[0].done, "the end of the first");
    expect(streams[0].text).toContain('event: end\ndata: {"reason":"replaced"}');
    expect([...streams.slice(1), beside].some((one) => one.done)).toBe(false);
  });
});
