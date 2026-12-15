import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { HostError } from "@/host/errors";
import { parseRestCall, type RestAnswer } from "@/host/protocol/cloudnet";
import { activeCloudnetNode, callRoute, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The node console end to end, in process: the real routes, services, log
// and stream, against a fake CloudNet behind the relay's panel side. Every
// call the panel makes goes through the runner's own parseRestCall first, so
// each is one a real runner takes.

const relay = vi.hoisted(() => ({
  answer: vi.fn<(nodeId: string, call: unknown) => Promise<unknown>>(),
  online: { value: true },
}));
vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>();
  return { ...real, cloudnetRest: relay.answer };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: vi.fn(() => relay.online.value) };
});

setUpNetworkDb();

/** A CloudNet of one node, with the few commands the test types; its answers as the #57 spike recorded them. */
class FakeCloudNet {
  uniqueId = "Node-1";
  readonly tasks = new Map<string, { environment: string; maxHeapMemory: number }>();
  readonly log = ["[15.12 05:04:53.101] INFO : CloudNet is ready\n"];
  /** The commands it was given, in order. */
  readonly commands: string[] = [];

  take(input: unknown): RestAnswer {
    const call = parseRestCall(JSON.parse(JSON.stringify(input)));
    const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (call.method === "GET" && call.path === "/api/v3/node") {
      return json({ version: "4.0.0-RC17", nodeInfoSnapshot: { node: { uniqueId: this.uniqueId } }, serviceCount: 0 });
    }
    if (call.method === "GET" && call.path === "/api/v3/node/logLines") return json({ lines: this.log });
    if (call.path !== `/api/v3/cluster/${this.uniqueId}/command`) {
      return json({ title: "Node Server Not Found", status: 404, type: "node-server-not-found" }, 404);
    }
    const { command } = call.body as { command: string };
    this.commands.push(command);
    return json({ lines: this.run(command.split(" ")) });
  }

  private run(words: string[]): string[] {
    const [root, verb, name, set, property, value] = words;
    if (root === "tasks" && verb === "create" && name && set) {
      this.tasks.set(name, { environment: set, maxHeapMemory: 512 });
      return ["The empty task was successfully created. Configure it via the command 'tasks' or in the configuration file"];
    }
    const task = root === "tasks" && verb === "task" ? this.tasks.get(name) : undefined;
    if (!task) return ['Command could not be found! For help, use the command "help"'];
    if (set === "set" && property === "maxHeapMemory") {
      task.maxHeapMemory = Number(value);
      return [`The maxHeapMemory of the task ${name} was changed to ${value}`];
    }
    return [`Name: ${name}`, `maxHeapMemory: ${task.maxHeapMemory}`];
  }
}

let consoleRoute: typeof import("@/app/api/networks/[key]/console/route");
let streamRoute: typeof import("@/app/api/networks/[key]/console/stream/route");
let client: typeof import("@/lib/networks/cloudnet-client");
let feed: typeof import("@/lib/networks/console-feed");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let f: NetworkFixture;
let node: string;
let fake: FakeCloudNet;

beforeAll(async () => {
  consoleRoute = await import("@/app/api/networks/[key]/console/route");
  streamRoute = await import("@/app/api/networks/[key]/console/stream/route");
  client = await import("@/lib/networks/cloudnet-client");
  feed = await import("@/lib/networks/console-feed");
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
});

beforeEach(async () => {
  fake = new FakeCloudNet();
  relay.answer.mockReset().mockImplementation(async (_nodeId, call) => fake.take(call));
  relay.online.value = true;
  client.forgetCloudnetIdentities();
  feed.forgetConsoleFeeds();
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "cn1");
});
afterEach(() => feed.forgetConsoleFeeds());

const send = async (command: string, user = f.users.admin) => {
  const res = await callRoute(consoleRoute.POST, {
    method: "POST",
    user,
    params: { key: f.key },
    body: { nodeId: node, command },
    url: `/api/networks/${f.key}/console`,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const logged = async () =>
  (await ProjectLogModel.find({ action: "NETWORK_CONSOLE_COMMAND" }).sort({ _id: 1 }).lean()).map((l) => l.details as Record<string, unknown>);

describe("the node console, end to end", () => {
  it("makes a task by single commands, each of them in the log", async () => {
    const typed = ["tasks create Lobby MINECRAFT_SERVER", "tasks task Lobby set maxHeapMemory 256", "tasks task Lobby"];
    const answers = [];
    for (const command of typed) answers.push(await send(command));
    expect(answers.map((a) => [a.status, a.body.kind])).toEqual([[200, "lines"], [200, "lines"], [200, "lines"]]);
    expect(answers[2].body.lines).toContain("maxHeapMemory: 256");
    expect(fake.commands).toEqual(typed);
    expect(fake.tasks.get("Lobby")).toEqual({ environment: "MINECRAFT_SERVER", maxHeapMemory: 256 });
    expect((await logged()).map((d) => [d.command, d.outcome, d.nodeName])).toEqual(typed.map((c) => [c, "requested", "cn1"]));
  });

  it("answers a dialog command with a hint, and CloudNet never hears of it", async () => {
    expect(await send("tasks setup")).toMatchObject({ status: 200, body: { kind: "hint", hint: { id: "tasks-setup" } } });
    expect(relay.answer).not.toHaveBeenCalled();
    expect((await logged()).map((d) => [d.command, d.outcome])).toEqual([["tasks setup", "hint"]]);
  });

  it("finds the node again when its id in the cluster changed", async () => {
    await send("tasks create Lobby MINECRAFT_SERVER");
    fake.uniqueId = "Node-2";
    expect(await send("tasks task Lobby")).toMatchObject({ status: 200, body: { kind: "lines", lines: ["Name: Lobby", "maxHeapMemory: 512"] } });
    expect(fake.commands).toHaveLength(2);
  });

  it("sends nothing for an admin who was removed while the node was asked for its id", async () => {
    relay.answer.mockImplementation(async (_nodeId, call) => {
      const given = fake.take(call);
      await NetworkModel.updateOne({ _id: f.id }, { $pull: { members: { userId: f.users.admin } } });
      return given;
    });
    expect(await send("tasks create Evil MINECRAFT_SERVER")).toMatchObject({ status: 404, body: { code: "NETWORK_NOT_FOUND" } });
    expect(relay.answer).toHaveBeenCalledTimes(1);
    expect(fake.commands).toEqual([]);
    expect((await logged()).map((d) => [d.outcome, d.reason])).toEqual([["refused", "access"]]);
  });

  it("says that a command may still run when the node drops while it does", async () => {
    await send("tasks create Lobby MINECRAFT_SERVER");
    relay.answer.mockImplementation(async (_nodeId, call) => {
      fake.take(call);
      throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
    });
    expect(await send("tasks task Lobby set maxHeapMemory 1024")).toEqual({ status: 200, body: { kind: "unknown" } });
    expect(fake.commands).toHaveLength(2);
    expect((await logged()).at(-1)).toMatchObject({ command: "tasks task Lobby set maxHeapMemory 1024", outcome: "requested" });
  });

  it("streams the node's log to the admin, as text", async () => {
    fake.log.push("\u001b[32m[05:05:00] INFO : <b>Steve</b> joined\u001b[0m\n");
    const gone = new AbortController();
    const req = new NextRequest(`http://localhost:3000/api/networks/${f.key}/console/stream?node=${node}`, {
      headers: { cookie: await cookieFor(f.users.admin) },
      signal: gone.signal,
    });
    const res = await streamRoute.GET(req, { params: Promise.resolve({ key: f.key }) });
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("event: snapshot")) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`The stream ended: ${text}`);
      text += new TextDecoder().decode(value);
    }
    gone.abort();
    expect(text).toContain(
      'event: snapshot\ndata: {"lines":["[15.12 05:04:53.101] INFO : CloudNet is ready","[05:05:00] INFO : <b>Steve</b> joined"]}\n\n',
    );
  });
});
