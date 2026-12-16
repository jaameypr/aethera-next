import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { HostError } from "@/host/errors";
import { HttpError } from "@/lib/api/errors";
import type { NetworkAccess } from "@/lib/networks/network-access";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The node console's commands (#57): one line, never a dialog command or one
// of the REST module, one at a time per user and network; each in the
// network's log with its full text before anything is sent, and the actor's
// right looked at again right before it is sent.

type Send = (nodeId: string, command: string, beforeSend?: () => Promise<void>) => Promise<string[]>;

const cloudnet = vi.hoisted(() => ({ command: vi.fn(), online: { value: true }, state: vi.fn() }));

vi.mock("@/lib/networks/cloudnet-client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/networks/cloudnet-client")>();
  return { ...real, cloudnetCommand: cloudnet.command };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: vi.fn(() => cloudnet.online.value) };
});

vi.mock("@/lib/networks/network-state", () => ({ getNetworkState: cloudnet.state }));

setUpNetworkDb();

let service: typeof import("@/lib/networks/console.service");
let resolveNetworkAccess: typeof import("@/lib/networks/network-access").resolveNetworkAccess;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

let f: NetworkFixture;
let node: string;
let admin: string;
let access: NetworkAccess;

beforeAll(async () => {
  service = await import("@/lib/networks/console.service");
  ({ resolveNetworkAccess } = await import("@/lib/networks/network-access"));
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ NodeModel } = await import("@/lib/db/models/node"));
  ({ UserModel } = await import("@/lib/db/models/user"));
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
});

/** What CloudNet answers; like the real client, only after `beforeSend` let the command go. */
const answering = (lines: string[]): Send => async (_node, _command, beforeSend) => {
  await beforeSend?.();
  return lines;
};
const failing = (err: unknown): Send => async (_node, _command, beforeSend) => {
  await beforeSend?.();
  throw err;
};

beforeEach(async () => {
  vi.restoreAllMocks();
  cloudnet.command.mockReset().mockImplementation(answering(["Lobby"]));
  cloudnet.online.value = true;
  service.forgetConsoleLocks();
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "cn1");
  admin = f.users.admin;
  access = (await resolveNetworkAccess(f.key, admin))!;
});

const run = (command: unknown, as = access, actor = admin, nodeId: unknown = node) =>
  service.runConsoleCommand(as, actor, nodeId, command);

async function entries(): Promise<{ projectKey: string; actor: string; details: Record<string, unknown> }[]> {
  const logs = await ProjectLogModel.find({ action: "NETWORK_CONSOLE_COMMAND" }).sort({ _id: 1 }).lean();
  return logs.map((l) => ({ projectKey: l.projectKey, actor: String(l.actor), details: l.details as Record<string, unknown> }));
}

async function failure(p: Promise<unknown>): Promise<{ statusCode?: number; code?: string; reason?: string; message: string }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { statusCode?: number; code?: string; reason?: string };
  }
  throw new Error("Not refused");
}

describe("a command", () => {
  it("is logged in full, sent once, and answered with plain lines", async () => {
    let loggedBefore = 0;
    cloudnet.command.mockImplementation(async (n: string, c: string, beforeSend?: () => Promise<void>) => {
      loggedBefore = (await entries()).length;
      return answering(["\u001b[32mLobby\u001b[0m"])(n, c, beforeSend);
    });
    expect(await run("tasks list")).toEqual({ kind: "lines", lines: ["Lobby"] });
    expect(loggedBefore).toBe(1);
    expect(cloudnet.command).toHaveBeenCalledTimes(1);
    expect(cloudnet.command).toHaveBeenCalledWith(node, "tasks list", expect.any(Function));
    expect(await entries()).toEqual([
      {
        projectKey: `_network:${f.id}`,
        actor: admin,
        details: {
          networkId: f.id,
          networkKey: f.key,
          networkName: "Lobby net",
          nodeId: node,
          nodeName: "cn1",
          command: "tasks list",
          outcome: "requested",
        },
      },
    ]);
  });

  it("is sent as it was typed, and its answer is bounded", async () => {
    cloudnet.command.mockImplementation(answering(Array.from({ length: 600 }, (_, i) => `${i} ${"x".repeat(5000)}`)));
    const answer = await run(" <img src=x onerror=alert(1)> ");
    expect(cloudnet.command.mock.calls[0][1]).toBe(" <img src=x onerror=alert(1)> ");
    expect((await entries())[0].details.command).toBe(" <img src=x onerror=alert(1)> ");
    if (answer.kind !== "lines") throw new Error("no lines");
    expect(answer.cut).toBe(true);
    expect(answer.lines).toHaveLength(512);
    for (const line of answer.lines) expect(line).toHaveLength(4096);
  });

  it("that makes many services is sent, with a note for the page", async () => {
    expect(await run("create by Lobby 10")).toEqual({ kind: "lines", lines: ["Lobby"], note: { id: "create-many", suggestions: [] } });
    expect(cloudnet.command).toHaveBeenCalledTimes(1);
  });

  it("that gives a server an address others can reach is sent, and warned about by what the network's tasks are", async () => {
    cloudnet.state.mockReset().mockResolvedValue({ tasks: [{ name: "Lobby", kind: "server" }, { name: "Proxy", kind: "proxy" }] });
    expect(await run("tasks task Lobby set hostAddress public")).toMatchObject({
      kind: "lines",
      note: { id: "public-server", suggestions: ["tasks task Lobby unset hostAddress"] },
    });
    expect(cloudnet.state).toHaveBeenCalledWith(f.id);
    expect(await run("tasks task Proxy set hostAddress public")).toMatchObject({ note: { id: "public-proxy" } });
    expect(cloudnet.command).toHaveBeenCalledTimes(2);
  });

  it("is answered though its network's tasks cannot be read, and reads them for no other command", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    cloudnet.state.mockReset().mockRejectedValue(new Error("no state"));
    expect(await run("tasks task Lobby set hostAddress public")).toEqual({ kind: "lines", lines: ["Lobby"] });
    expect(cloudnet.state).toHaveBeenCalledTimes(1);
    expect(await run("tasks create Proxy VELOCITY")).toMatchObject({ note: { id: "proxy-task" } });
    await run("tasks list");
    expect(cloudnet.state).toHaveBeenCalledTimes(1);
    warned.mockRestore();
  });

  it("that asks questions gets a hint: logged, and not sent", async () => {
    expect(await run("tasks setup")).toMatchObject({ kind: "hint", hint: { id: "tasks-setup" } });
    expect(await run("exit")).toMatchObject({ kind: "hint", hint: { id: "shutdown", suggestions: [] } });
    expect(cloudnet.command).not.toHaveBeenCalled();
    expect((await entries()).map((e) => [e.details.command, e.details.outcome, e.details.hint])).toEqual([
      ["tasks setup", "hint", "tasks-setup"],
      ["exit", "hint", "shutdown"],
    ]);
  });

  it.each([
    "rest user create x yyyyyy", "REST user x", "/rest user x", "re\u017Ft user aethera", "\u2003rest user", "\trest user x",
    "rest user x\ntasks list",
  ])("of the REST module is refused, logged in full and not sent: %j", async (command) => {
    expect(await failure(run(command))).toMatchObject({ statusCode: 400, code: "COMMAND_REFUSED", reason: "rest" });
    expect((await entries()).map((e) => e.details)).toEqual([
      expect.objectContaining({ command, outcome: "refused", reason: "rest" }),
    ]);
    expect(cloudnet.command).not.toHaveBeenCalled();
  });

  it.each(["tasks list\ntasks setup", "tasks list\n", "a\rb", "a\u0000b", "a\u200Bb", "a\u2028b", "a\u001b[31mb"])(
    "that is not one plain line is refused, logged in full and not sent: %j",
    async (command) => {
      expect(await failure(run(command))).toMatchObject({ statusCode: 400, code: "COMMAND_REFUSED", reason: "lines" });
      expect((await entries()).map((e) => e.details)).toEqual([
        expect.objectContaining({ command, outcome: "refused", reason: "lines" }),
      ]);
      expect(cloudnet.command).not.toHaveBeenCalled();
    },
  );

  it.each(["a".repeat(1025), "", "   ", 42, null, undefined, { command: "x" }, [["tasks list"]]])(
    "that is none is refused without an entry: %j",
    async (command) => {
      expect(await failure(run(command))).toMatchObject({ statusCode: 400, code: "COMMAND_INVALID" });
      expect(await entries()).toEqual([]);
      expect(cloudnet.command).not.toHaveBeenCalled();
    },
  );

  it("is not sent when its entry cannot be written, and the log's error is not told", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ProjectLogModel, "create").mockRejectedValue(new Error("mongodb://user:secret@db is down") as never);
    const thrown = await failure(run("tasks list"));
    expect(thrown).toMatchObject({ statusCode: 500, code: "INTERNAL_ERROR" });
    expect(thrown.message).not.toContain("secret");
    expect(cloudnet.command).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await run("tasks list")).toMatchObject({ kind: "lines" });
  });
});

describe("one command at a time", () => {
  it("per user and network: another is refused and logged, until the first has its answer", async () => {
    let finish!: (lines: string[]) => void;
    const held = new Promise<string[]>((resolve) => (finish = resolve));
    cloudnet.command.mockImplementationOnce(async (_n: string, _c: string, beforeSend?: () => Promise<void>) => {
      await beforeSend?.();
      return held;
    });
    const first = run("tasks list");
    await vi.waitFor(() => expect(cloudnet.command).toHaveBeenCalledTimes(1));

    expect(await failure(run("service list"))).toMatchObject({ statusCode: 409, code: "COMMAND_BUSY" });
    expect((await entries()).map((e) => [e.details.command, e.details.outcome, e.details.reason])).toEqual([
      ["tasks list", "requested", undefined],
      ["service list", "refused", "busy"],
    ]);
    // Another user of the network is not held up.
    const owner = (await resolveNetworkAccess(f.key, f.users.owner))!;
    expect(await run("tasks list", owner, f.users.owner)).toMatchObject({ kind: "lines" });

    finish(["done"]);
    expect(await first).toEqual({ kind: "lines", lines: ["done"] });
    expect(await run("tasks list")).toMatchObject({ kind: "lines" });
  });

  it("counts two sent at once as two", async () => {
    const both = await Promise.allSettled([run("tasks list"), run("service list")]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(cloudnet.command).toHaveBeenCalledTimes(1);
  });
});

describe("how many commands", () => {
  const limited = { statusCode: 429, code: "COMMAND_LIMIT" };

  it("are taken in a minute: past that they are refused without an entry, whatever they are", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(service.CONSOLE_COMMANDS_PER_MINUTE).toBe(60);
      for (let i = 0; i < 20; i++) {
        await run("tasks list");
        await failure(run("rest user x"));
        await run("tasks setup");
      }
      expect(await entries()).toHaveLength(60);
      for (const command of ["tasks list", "rest user x", "a\nb", "tasks setup"]) {
        expect(await failure(run(command))).toMatchObject(limited);
      }
      expect(await entries()).toHaveLength(60);
      expect(cloudnet.command).toHaveBeenCalledTimes(20);
      // Another user of the network has a count of their own.
      const owner = (await resolveNetworkAccess(f.key, f.users.owner))!;
      expect(await run("tasks list", owner, f.users.owner)).toMatchObject({ kind: "lines" });
      vi.setSystemTime(Date.now() + 60_000);
      expect(await run("tasks list")).toMatchObject({ kind: "lines" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("are refused beside a running one: one entry says so, however many there are", async () => {
    let finish!: (lines: string[]) => void;
    const held = new Promise<string[]>((resolve) => (finish = resolve));
    const holding: Send = async (_n, _c, beforeSend) => {
      await beforeSend?.();
      return held;
    };
    cloudnet.command.mockImplementationOnce(holding);
    const first = run("tasks list");
    await vi.waitFor(() => expect(cloudnet.command).toHaveBeenCalledTimes(1));
    const others = await Promise.all(Array.from({ length: 10 }, (_, i) => failure(run(`busy ${i}`))));
    for (const other of others) expect(other).toMatchObject({ statusCode: 409, code: "COMMAND_BUSY" });
    expect((await entries()).map((e) => e.details.reason)).toEqual([undefined, "busy"]);
    finish(["done"]);
    await first;

    // The next running command has one of its own.
    cloudnet.command.mockImplementationOnce(() => new Promise(() => {}));
    void run("tasks list");
    await vi.waitFor(() => expect(cloudnet.command).toHaveBeenCalledTimes(2));
    await failure(run("busy again"));
    await failure(run("busy again"));
    expect((await entries()).map((e) => e.details.reason)).toEqual([undefined, "busy", undefined, "busy"]);
  });
});

describe("a node", () => {
  it("of another network is not found: nothing sent, nothing logged", async () => {
    const { createNetwork } = await import("@/lib/networks/network.service");
    const other = await createNetwork("Other", "other", f.users.outsider);
    const theirs = await activeCloudnetNode(other.id, "cn2");
    for (const id of [theirs, "65f0000000000000000000aa", "nope", 5, null, { $ne: null }]) {
      expect(await failure(run("tasks list", access, admin, id))).toMatchObject({ statusCode: 404, code: "NODE_NOT_FOUND" });
    }
    expect(await entries()).toEqual([]);
    expect(cloudnet.command).not.toHaveBeenCalled();
  });

  it("that is offline gets nothing, and the attempt is logged", async () => {
    cloudnet.online.value = false;
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 409, code: "NODE_OFFLINE" });
    expect((await entries()).map((e) => e.details)).toEqual([
      expect.objectContaining({ command: "tasks list", outcome: "refused", reason: "offline" }),
    ]);
    expect(cloudnet.command).not.toHaveBeenCalled();
  });

  it("that cannot be asked before the command is out is offline, and the entry says it was not sent", async () => {
    cloudnet.command.mockImplementation(async () => Promise.reject(new HostError("HOST_UNREACHABLE", "away")));
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 409, code: "NODE_OFFLINE" });
    expect((await entries()).map((e) => e.details)).toEqual([
      expect.objectContaining({ command: "tasks list", outcome: "refused", reason: "offline" }),
    ]);
  });
});

describe("a command whose end is not known", () => {
  it.each([
    ["CloudNet did not answer in time", () => new HostError("CLOUDNET_UNREACHABLE", "late")],
    ["the node dropped while it ran", () => new HostError("HOST_UNREACHABLE", "dropped")],
    ["its answer was too large", () => new HostError("TOO_LARGE", "large")],
    ["the node's answer was not well-formed", () => new HttpError(502, "bad", "MALFORMED_ANSWER")],
    ["something failed on the way back", () => new Error("odd")],
  ])("may still run: %s", async (_what, err) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    cloudnet.command.mockImplementation(failing(err()));
    expect(await run("tasks list")).toEqual({ kind: "unknown" });
    expect(cloudnet.command).toHaveBeenCalledTimes(1);
    expect((await entries()).map((e) => e.details.outcome)).toEqual(["requested"]);
    // It does not hold up the next one.
    cloudnet.command.mockImplementation(answering(["ok"]));
    expect(await run("tasks list")).toMatchObject({ kind: "lines" });
  });

  it("is told apart from one the node refused: its error is passed on, and the entry says refused", async () => {
    for (const err of [
      new HttpError(409, "old runner", "RUNNER_TOO_OLD"),
      new HostError("REFUSED", "not taken"),
      new HostError("REST_AUTH_FAILED", "no token"),
    ]) {
      cloudnet.command.mockImplementationOnce(failing(err));
      expect(await failure(run("tasks list"))).toBe(err);
    }
    expect((await entries()).map((e) => [e.details.outcome, e.details.reason])).toEqual([
      ["refused", "node"],
      ["refused", "node"],
      ["refused", "node"],
    ]);
  });

  it("is told apart from CloudNet's own error, which is shown", async () => {
    cloudnet.command.mockImplementationOnce(failing(new HttpError(502, "CloudNet answered 500: boom", "CLOUDNET_ANSWER")));
    expect(await failure(run("tasks list"))).toMatchObject({ code: "CLOUDNET_ANSWER" });
    expect((await entries()).map((e) => e.details.outcome)).toEqual(["requested"]);
  });
});

describe("a right that is gone by the time the command would be sent", () => {
  const members = (update: Record<string, unknown>) => NetworkModel.updateOne({ _id: f.id }, update);
  /** The client has asked for the node's id; only then is the right taken, and the command would go. */
  const losing = (lose: () => Promise<unknown>) =>
    cloudnet.command.mockImplementation(async (_n: string, _c: string, beforeSend?: () => Promise<void>) => {
      await lose();
      await beforeSend!();
      throw new Error("The command was sent");
    });

  it("is refused after the member was removed, and the entry says it was not sent", async () => {
    losing(() => members({ $pull: { members: { userId: admin } } }));
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 404, code: "NETWORK_NOT_FOUND" });
    expect((await entries()).map((e) => e.details)).toEqual([
      expect.objectContaining({ command: "tasks list", outcome: "refused", reason: "access" }),
    ]);
  });

  it("is refused after the member became a manager", async () => {
    losing(() => members({ $set: { "members.0.role": "manager" } }));
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 403, code: "NETWORK_FORBIDDEN" });
    expect((await entries())[0].details).toMatchObject({ outcome: "refused", reason: "access" });
  });

  it("is refused after the node left the network, and after the network's key went to another one", async () => {
    losing(() => NodeModel.updateOne({ _id: node }, { $set: { state: "removed" } }));
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 404, code: "NODE_NOT_FOUND" });
    expect(await failure(service.assertConsoleAccess({ ...access, id: "65f0000000000000000000ab" }, admin, node))).toMatchObject({
      statusCode: 404,
    });
  });

  it("is refused after the account was disabled or deleted", async () => {
    losing(() => UserModel.updateOne({ _id: admin }, { $set: { enabled: false } }));
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 404 });
    losing(() => UserModel.deleteOne({ _id: admin }));
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 404 });
    expect((await entries()).map((e) => e.details.reason)).toEqual(["access", "access"]);
  });

  it("is offline when the node went away meanwhile", async () => {
    losing(async () => (cloudnet.online.value = false));
    expect(await failure(run("tasks list"))).toMatchObject({ statusCode: 409, code: "NODE_OFFLINE" });
    expect((await entries())[0].details).toMatchObject({ outcome: "refused", reason: "offline" });
  });
});
