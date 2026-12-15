import { describe, it, expect, vi, beforeEach } from "vitest";
import { HostError } from "@/host/errors";
import { consoleCommandPath, parseRestCall, type RestAnswer, type RestCall } from "@/host/protocol/cloudnet";

// The panel's client of a node's CloudNet REST API: the node's own id, its
// log lines and one console command, all through the relay. The relay is
// mocked here; every call made is one the real relay takes.

const rest = vi.hoisted(() => vi.fn<(nodeId: string, call: unknown) => Promise<unknown>>());
vi.mock("@/lib/nodes/cloudnet.service", () => ({ cloudnetRest: rest }));

const client = await import("@/lib/networks/cloudnet-client");

const json = (body: unknown, status = 200): RestAnswer => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});
const nodeInfo = (uniqueId: unknown) => json({ version: "4", nodeInfoSnapshot: { node: { uniqueId, listeners: [] } } });

/** The calls made, each checked by the relay's own rule. */
const calls = () => rest.mock.calls.map(([nodeId, call]) => [nodeId, parseRestCall(call)] as [string, RestCall]);

async function failure(p: Promise<unknown>): Promise<{ message: string; code?: string; statusCode?: number }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { code?: string; statusCode?: number };
  }
  throw new Error("Not refused");
}

beforeEach(() => {
  rest.mockReset();
  client.forgetCloudnetIdentities();
});

describe("the node's id in its cluster", () => {
  it("is read from the node's info once, and kept per node", async () => {
    rest.mockResolvedValueOnce(nodeInfo("Node-1")).mockResolvedValueOnce(nodeInfo("Node-2"));
    expect(await client.cloudnetIdentity("n1")).toBe("Node-1");
    expect(await client.cloudnetIdentity("n1")).toBe("Node-1");
    expect(calls()).toEqual([["n1", { method: "GET", path: "/api/v3/node", query: {} }]]);
    expect(await client.cloudnetIdentity("n2")).toBe("Node-2");
    expect(rest).toHaveBeenCalledTimes(2);
  });

  it.each(["bad/id", "", "..", 5, null, undefined, "n".repeat(65)])("is refused when CloudNet says %j, and not kept", async (id) => {
    rest.mockResolvedValue(nodeInfo(id));
    expect(await failure(client.cloudnetIdentity("n1"))).toMatchObject({ code: "CLOUDNET_ANSWER", statusCode: 502 });
    await failure(client.cloudnetIdentity("n1"));
    expect(rest).toHaveBeenCalledTimes(2);
  });

  it("is refused when the answer has no such field, or is no JSON", async () => {
    for (const answer of [json({}), json(null), json([]), { status: 200, contentType: "text/html", body: "<html>" }]) {
      rest.mockResolvedValueOnce(answer);
      expect(await failure(client.cloudnetIdentity("n1"))).toMatchObject({ code: "CLOUDNET_ANSWER" });
    }
  });
});

describe("an answer of CloudNet", () => {
  it("is its JSON, and an error for a status that is no success", () => {
    expect(client.readJson(json({ a: 1 }))).toEqual({ a: 1 });
    for (const status of [302, 400, 404, 500]) {
      let thrown: unknown;
      try {
        client.readJson(json({ title: "boom" }, status));
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(client.CloudnetAnswerError);
      expect(thrown).toMatchObject({ statusCode: 502, code: "CLOUDNET_ANSWER", message: `CloudNet answered ${status}: boom` });
    }
  });

  it("gives its error's text as one plain line of at most 200 characters", () => {
    const said = (body: unknown) => {
      try {
        client.readJson(json(body, 500));
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error("Not refused");
    };
    expect(said({ detail: "only a detail" })).toBe("CloudNet answered 500: only a detail");
    expect(said({ title: "\u001b[31mred\u0007\nline" })).toBe("CloudNet answered 500: redline");
    expect(said({ title: "x".repeat(500) }).length).toBeLessThanOrEqual("CloudNet answered 500: ".length + 200);
    expect(said({ title: 5 })).toBe("CloudNet answered 500");
    expect(said(null)).toBe("CloudNet answered 500");
  });
});

describe("the log lines", () => {
  it("are asked for with their time and level, and only the last 512 texts are kept", async () => {
    const all = Array.from({ length: 600 }, (_, i) => `line ${i}`);
    rest.mockResolvedValueOnce(json({ lines: [...all.slice(0, 599), 7, null, all[599]] }));
    const lines = await client.cloudnetLogLines("n1");
    expect(client.CONSOLE_LOG_FORMAT).toBe("ansi");
    expect(calls()).toEqual([["n1", { method: "GET", path: "/api/v3/node/logLines", query: { format: "ansi" } }]]);
    expect(lines).toEqual(all.slice(-512));
  });

  it("are an error when the answer has none, or the node cannot be asked", async () => {
    rest.mockResolvedValueOnce(json({ nothing: 1 }));
    expect(await failure(client.cloudnetLogLines("n1"))).toMatchObject({ code: "CLOUDNET_ANSWER" });
    rest.mockRejectedValueOnce(new HostError("HOST_UNREACHABLE", "away"));
    expect(await failure(client.cloudnetLogLines("n1"))).toMatchObject({ code: "HOST_UNREACHABLE" });
  });
});

describe("a command", () => {
  const COMMAND = { method: "POST", path: "/api/v3/cluster/Node-1/command", query: {}, body: { command: "tasks list" } };

  it("goes to the node's own path, and gives the lines as CloudNet wrote them", async () => {
    rest.mockResolvedValueOnce(nodeInfo("Node-1")).mockResolvedValueOnce(json({ lines: ["\u001b[32mLobby\u001b[0m"] }));
    expect(await client.cloudnetCommand("n1", "tasks list")).toEqual(["\u001b[32mLobby\u001b[0m"]);
    expect(rest).toHaveBeenLastCalledWith("n1", COMMAND);
    expect(calls()).toHaveLength(2);
  });

  it("asks for the id again once on a 404 (the node has a new one), and tries once more", async () => {
    const gone = json({ title: "Node Server Not Found", status: 404, type: "node-server-not-found" }, 404);
    rest
      .mockResolvedValueOnce(nodeInfo("Node-1"))
      .mockResolvedValueOnce(gone)
      .mockResolvedValueOnce(nodeInfo("Node-2"))
      .mockResolvedValueOnce(json({ lines: ["ok"] }));
    expect(await client.cloudnetCommand("n1", "tasks list")).toEqual(["ok"]);
    expect(calls().map(([, c]) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v3/node",
      `POST ${consoleCommandPath("Node-1")}`,
      "GET /api/v3/node",
      `POST ${consoleCommandPath("Node-2")}`,
    ]);

    rest.mockReset().mockImplementation(async (_n, call) => ((call as RestCall).method === "GET" ? nodeInfo("Node-3") : gone));
    expect(await failure(client.cloudnetCommand("n1", "tasks list"))).toMatchObject({
      code: "CLOUDNET_ANSWER",
      message: "CloudNet answered 404: Node Server Not Found",
    });
    expect(calls().filter(([, c]) => c.method === "POST")).toHaveLength(2);
  });

  it("asks `beforeSend` right before each time it is sent, after the node's id is known, and sends nothing if that throws", async () => {
    const order: string[] = [];
    rest.mockImplementation(async (_n, call) => {
      const c = call as RestCall;
      order.push(c.method);
      return c.method === "GET" ? nodeInfo("Node-1") : json({ title: "gone" }, 404);
    });
    const before = vi.fn(async () => void order.push("check"));
    await failure(client.cloudnetCommand("n1", "tasks list", before));
    expect(order).toEqual(["GET", "check", "POST", "GET", "check", "POST"]);

    order.length = 0;
    const no = async () => Promise.reject(new Error("no longer"));
    expect(await failure(client.cloudnetCommand("n1", "tasks list", no))).toMatchObject({ message: "no longer" });
    expect(order).not.toContain("POST");
  });

  it("gives CloudNet's own error, as a 502", async () => {
    rest.mockResolvedValueOnce(nodeInfo("Node-1")).mockResolvedValueOnce(json({ title: "boom" }, 500));
    const thrown = await failure(client.cloudnetCommand("n1", "tasks list"));
    expect(thrown).toMatchObject({ statusCode: 502, code: "CLOUDNET_ANSWER" });
    expect(thrown.message).toContain("boom");
    // Its status and its own words on their own as well, for a page that says the rest in the user's language.
    expect((thrown as { answered?: unknown }).answered).toEqual({ status: expect.any(Number), said: "boom" });
  });

  it("says that the runner is too old when it does not take the path, for a command and for the log", async () => {
    const old = new HostError("PATH_REFUSED", "The relay does not take this path");
    rest.mockResolvedValueOnce(nodeInfo("Node-1")).mockRejectedValue(old);
    const want = {
      statusCode: 409,
      code: "RUNNER_TOO_OLD",
      message: "This node's runner does not know the CloudNet console yet. Update it under Admin → Nodes.",
    };
    expect(await failure(client.cloudnetCommand("n1", "tasks list"))).toMatchObject(want);
    expect(await failure(client.cloudnetLogLines("n1"))).toMatchObject(want);
  });

  it("passes on every other failure as it is, and sends nothing again", async () => {
    rest.mockResolvedValueOnce(nodeInfo("Node-1")).mockRejectedValue(new HostError("CLOUDNET_UNREACHABLE", "no answer in time"));
    expect(await failure(client.cloudnetCommand("n1", "tasks list"))).toMatchObject({ code: "CLOUDNET_UNREACHABLE" });
    expect(calls().filter(([, c]) => c.method === "POST")).toHaveLength(1);
  });
});
