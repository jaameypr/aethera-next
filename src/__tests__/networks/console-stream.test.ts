import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { HostError } from "@/host/errors";
import { holdConsoleStream } from "@/lib/networks/console-streams";
import { activeCloudnetNode, callRoute, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// GET /api/networks/<key>/console/stream?node=<id>: the node's console for
// those with network.node-console there, and only for as long as they have
// it: an open stream ends within 30 s of the right being gone.

const logLines = vi.hoisted(() => vi.fn<(nodeId: string) => Promise<string[]>>());
vi.mock("@/lib/networks/cloudnet-client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/networks/cloudnet-client")>();
  return { ...real, cloudnetLogLines: logLines };
});

/** The checks of open streams: how many have their answer, and whether the next ones get none. */
const checks = vi.hoisted(() => ({ answered: 0, hang: false }));
vi.mock("@/lib/networks/console.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/networks/console.service")>();
  const assertConsoleAccess: typeof real.assertConsoleAccess = async (...args) => {
    if (checks.hang) await new Promise(() => {});
    return real.assertConsoleAccess(...args).finally(() => (checks.answered += 1));
  };
  return { ...real, assertConsoleAccess };
});

setUpNetworkDb();

let GET: typeof import("@/app/api/networks/[key]/console/stream/route").GET;
let feed: typeof import("@/lib/networks/console-feed");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let f: NetworkFixture;
let node: string;

beforeAll(async () => {
  ({ GET } = await import("@/app/api/networks/[key]/console/stream/route"));
  feed = await import("@/lib/networks/console-feed");
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ NodeModel } = await import("@/lib/db/models/node"));
  ({ UserModel } = await import("@/lib/db/models/user"));
});

const open: AbortController[] = [];

beforeEach(async () => {
  logLines.mockReset().mockResolvedValue(["<b>hello</b>"]);
  feed.forgetConsoleFeeds();
  Object.assign(checks, { answered: 0, hang: false });
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "cn1");
});
afterEach(() => {
  vi.useRealTimers();
  for (const one of open.splice(0)) one.abort();
  feed.forgetConsoleFeeds();
});

const url = (nodeId = node) => `/api/networks/${f.key}/console/stream?node=${nodeId}`;
const get = (user: string | null, nodeId = node) =>
  callRoute(GET, { method: "GET", user, params: { key: f.key }, url: url(nodeId) });

/** Real time, whatever the fake timers do: the database answers on its own. */
async function until(check: () => boolean, what: string): Promise<void> {
  const end = performance.now() + 10_000;
  while (!check()) {
    if (performance.now() > end) throw new Error(`Not in time: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Opens the stream as a browser would and reads on until it ends. */
async function watch(user: string) {
  const gone = new AbortController();
  open.push(gone);
  const req = new NextRequest(`http://localhost:3000${url()}`, {
    headers: { cookie: await cookieFor(user) },
    signal: gone.signal,
  });
  const res = await GET(req, { params: Promise.resolve({ key: f.key }) });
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

/** The timers only: the database's own work goes on. */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

describe("who may watch the console", () => {
  it("is not a manager or a viewer (403), nor anyone who is not in the network (404)", async () => {
    expect((await get(f.users.manager)).status).toBe(403);
    expect((await get(f.users.viewer)).status).toBe(403);
    expect((await get(f.users.outsider)).status).toBe(404);
    expect((await get(f.users.superadmin)).status).toBe(404);
    expect((await get(null)).status).toBe(401);
    expect(logLines).not.toHaveBeenCalled();
  });

  it("is not told of a node of another network, or of none", async () => {
    const { createNetwork } = await import("@/lib/networks/network.service");
    const other = await createNetwork("Other", "other", f.users.outsider);
    const theirs = await activeCloudnetNode(other.id, "cn2");
    for (const id of [theirs, "nope", ""]) {
      const res = await get(f.users.admin, id);
      expect([res.status, (await res.json()).code]).toEqual([404, "NODE_NOT_FOUND"]);
    }
    expect((await callRoute(GET, { method: "GET", user: f.users.admin, params: { key: f.key }, url: `/api/networks/${f.key}/console/stream` })).status).toBe(404);
    expect(logLines).not.toHaveBeenCalled();
  });

  it("is not told of a revoked node, nor of one that is not enrolled yet", async () => {
    for (const state of ["revoked", "pending"]) {
      await NodeModel.updateOne({ _id: node }, { $set: { state } });
      const res = await get(f.users.admin);
      expect([state, res.status, (await res.json()).code]).toEqual([state, 404, "NODE_NOT_FOUND"]);
    }
    expect(logLines).not.toHaveBeenCalled();
  });

  it("is an admin and the owner: the log so far, what is new, and whether the node can be reached", async () => {
    for (const user of [f.users.admin, f.users.owner]) {
      const stream = await watch(user);
      expect(stream.res.status).toBe(200);
      expect(stream.res.headers.get("content-type")).toContain("text/event-stream");
      await until(() => stream.text.includes("event: snapshot"), "the snapshot");
      expect(stream.text).toContain('event: snapshot\ndata: {"lines":["<b>hello</b>"]}\n\n');
      stream.gone.abort();
      await until(() => stream.done, "the end");
    }
  });

  it("gets the events by their names, without the type in them", async () => {
    fakeTimers();
    const stream = await watch(f.users.admin);
    await until(() => stream.text.includes("event: snapshot"), "the snapshot");
    logLines.mockResolvedValueOnce(["<b>hello</b>", "two"]).mockRejectedValue(new HostError("HOST_UNREACHABLE", "x"));
    await vi.advanceTimersByTimeAsync(2000);
    await until(() => stream.text.includes("event: state"), "the state");
    expect(stream.text).toContain('event: lines\ndata: {"lines":["two"],"gap":false}\n\n');
    expect(stream.text).toContain('event: state\ndata: {"reachable":false,"code":"HOST_UNREACHABLE"}\n\n');
  });
});

describe("an open console", () => {
  const members = (update: Record<string, unknown>) => NetworkModel.updateOne({ _id: f.id }, update);

  /** The admin's stream, the right taken with `lose`, and 30 s later. */
  async function after(lose: () => Promise<unknown>) {
    fakeTimers();
    const stream = await watch(f.users.admin);
    await until(() => stream.text.includes("event: snapshot"), "the snapshot");
    await lose();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(stream.text).not.toContain("event: end");
    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => stream.done, "the end of the stream");
    return stream;
  }

  async function expectEnded(stream: { text: string }, reason = "access") {
    expect(stream.text).toContain(`event: end\ndata: {"reason":"${reason}"}\n\n`);
    const asked = logLines.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logLines.mock.calls.length).toBe(asked);
  }

  it("ends when the member was removed, and the node is not asked any more", async () => {
    await expectEnded(await after(() => members({ $pull: { members: { userId: f.users.admin } } })));
  });

  it("ends when the member became a manager", async () => {
    await expectEnded(await after(() => members({ $set: { "members.0.role": "manager" } })));
  });

  it("ends for the node alone when it was removed or revoked: the right to the others is still there", async () => {
    await expectEnded(await after(() => NodeModel.updateOne({ _id: node }, { $set: { state: "removed" } })), "node");
    vi.useRealTimers();
    f = await networkFixture();
    node = await activeCloudnetNode(f.id, "cn3");
    await expectEnded(await after(() => NodeModel.updateOne({ _id: node }, { $set: { state: "revoked" } })), "node");
  });

  it("ends when the network is gone", async () => {
    await expectEnded(await after(() => NetworkModel.deleteOne({ _id: f.id })));
  });

  it("ends when its login does: the page connects again with the new one, or is told that there is none", async () => {
    vi.stubEnv("JWT_ACCESS_TTL", "1m");
    fakeTimers();
    const stream = await watch(f.users.admin);
    await until(() => stream.text.includes("event: snapshot"), "the snapshot");
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => checks.answered === 1, "the check's answer");
    await vi.advanceTimersByTimeAsync(27_000);
    expect(stream.text).not.toContain("event: end");
    await vi.advanceTimersByTimeAsync(3_000);
    await until(() => stream.done, "the end of the stream");
    await expectEnded(stream, "login");
    vi.unstubAllEnvs();
  });

  it("is not ended at once by a login that lasts longer than a timer can", async () => {
    vi.stubEnv("JWT_ACCESS_TTL", "365d");
    fakeTimers();
    const stream = await watch(f.users.admin);
    await until(() => stream.text.includes("event: snapshot"), "the snapshot");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stream.text).not.toContain("event: end");
    vi.unstubAllEnvs();
  });

  it("ends when the account was disabled or deleted", async () => {
    await expectEnded(await after(() => UserModel.updateOne({ _id: f.users.admin }, { $set: { enabled: false } })));
    vi.useRealTimers();
    f = await networkFixture();
    node = await activeCloudnetNode(f.id, "cn3");
    await expectEnded(await after(() => UserModel.deleteOne({ _id: f.users.admin })));
  });

  it("goes on while the right is there", async () => {
    fakeTimers();
    const stream = await watch(f.users.admin);
    await until(() => stream.text.includes("event: snapshot"), "the snapshot");
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await until(() => checks.answered === i, "the check's answer");
      // What would follow from it.
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(stream.done).toBe(false);
    expect(stream.text).not.toContain("event: end");
  });

  it("ends when a check has no answer by the time of the next", async () => {
    fakeTimers();
    const stream = await watch(f.users.admin);
    await until(() => stream.text.includes("event: snapshot"), "the snapshot");
    checks.hang = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stream.text).not.toContain("event: end");
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => stream.done, "the end of the stream");
    await expectEnded(stream, "unchecked");
  });

  it("ends when the right cannot be looked at: the page connects again, and is checked anew", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const find = vi.spyOn(NetworkModel, "findOne");
    const stream = await after(async () => {
      find.mockImplementation(() => {
        throw new Error("mongodb://user:secret@db is down");
      });
    });
    find.mockRestore();
    await expectEnded(stream, "unchecked");
    expect(stream.text).not.toContain("secret");
    warn.mockRestore();
  });

  it("is one of ten at most per user and node: a new one ends the oldest, and nobody else's", async () => {
    const owners = await watch(f.users.owner);
    const streams: Awaited<ReturnType<typeof watch>>[] = [];
    for (let i = 0; i < 10; i++) {
      streams.push(await watch(f.users.admin));
      await until(() => streams[i].text.includes("event: snapshot"), "the snapshot");
    }
    expect(streams.some((s) => s.done)).toBe(false);
    const eleventh = await watch(f.users.admin);
    await until(() => streams[0].done, "the end of the oldest");
    expect(streams[0].text).toContain('event: end\ndata: {"reason":"replaced"}\n\n');
    await until(() => eleventh.text.includes("event: snapshot"), "the snapshot");

    // One that leaves makes room.
    streams[1].gone.abort();
    await until(() => streams[1].done, "the end of the one that left");
    const twelfth = await watch(f.users.admin);
    await until(() => twelfth.text.includes("event: snapshot"), "the snapshot");
    expect([owners, ...streams.slice(2), eleventh, twelfth].map((s) => s.done)).toEqual(Array(11).fill(false));

    for (const one of open.splice(0)) one.abort();
    await until(() => twelfth.done && owners.done, "the end of all");
    expect(globalThis.aetheraConsoleStreams?.size).toBe(0);
  });

  it("is one of twenty at most per user and network, whatever each of them watches", () => {
    const ended: string[] = [];
    const hold = (user: string, network: string, of: string) => holdConsoleStream(user, network, of, () => ended.push(`${user} ${of}`));
    const mine = Array.from({ length: 20 }, (_, i) => hold("u1", "n1", `service:${i}`));
    const others = [hold("u2", "n1", "service:0"), hold("u1", "n2", "other")];
    expect(ended).toEqual([]);
    const more = [hold("u1", "n1", "service:20"), hold("u1", "n1", "service:20")];
    expect(ended).toEqual(["u1 service:0", "u1 service:1"]);
    // One that has ended by itself makes room, and is not ended again.
    mine[0]();
    mine[2]();
    more.push(hold("u1", "n1", "service:21"));
    expect(ended).toHaveLength(2);
    for (const leave of [...mine, ...others, ...more]) leave();
    expect(globalThis.aetheraConsoleStreams?.size).toBe(0);
  });

  it("lets go of the node when the browser leaves", async () => {
    fakeTimers();
    const stream = await watch(f.users.admin);
    await until(() => stream.text.includes("event: snapshot"), "the snapshot");
    stream.gone.abort();
    await until(() => stream.done, "the end of the stream");
    const asked = logLines.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logLines.mock.calls.length).toBe(asked);
  });
});
