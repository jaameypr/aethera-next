import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { HttpError } from "@/lib/api/errors";
import { CloudnetAnswerError } from "@/lib/networks/cloudnet-client";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// POST /api/networks/<key>/console: for those with network.node-console in
// that network only (its owner and admins), whatever their global rights,
// and only for a node of that network.

const cloudnet = vi.hoisted(() => ({ command: vi.fn(), online: { value: true } }));

vi.mock("@/lib/networks/cloudnet-client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/networks/cloudnet-client")>();
  return { ...real, cloudnetCommand: cloudnet.command };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: vi.fn(() => cloudnet.online.value) };
});

setUpNetworkDb();

let POST: typeof import("@/app/api/networks/[key]/console/route").POST;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let f: NetworkFixture;
let node: string;

beforeAll(async () => {
  ({ POST } = await import("@/app/api/networks/[key]/console/route"));
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
});

beforeEach(async () => {
  cloudnet.command.mockReset().mockImplementation(async (_n: string, _c: string, beforeSend?: () => Promise<void>) => {
    await beforeSend?.();
    return ["Lobby"];
  });
  cloudnet.online.value = true;
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "cn1");
});

const post = (user: string | null, body: unknown = { nodeId: node, command: "tasks list" }, key = f.key) =>
  callRoute(POST, { method: "POST", user, params: { key }, body, url: `/api/networks/${key}/console` });
const entries = () => ProjectLogModel.countDocuments({ action: "NETWORK_CONSOLE_COMMAND" });

describe("who may send a command", () => {
  it("is not a manager or a viewer (403), nor anyone who is not in the network (404), a global admin included", async () => {
    expect((await post(f.users.manager)).status).toBe(403);
    expect((await post(f.users.viewer)).status).toBe(403);
    expect((await post(f.users.outsider)).status).toBe(404);
    expect((await post(f.users.superadmin)).status).toBe(404);
    expect((await post(null)).status).toBe(401);
    expect((await post(f.users.admin, undefined, "nothere")).status).toBe(404);
    expect(cloudnet.command).not.toHaveBeenCalled();
    expect(await entries()).toBe(0);
  });

  it("is an admin and the owner of the network", async () => {
    for (const user of [f.users.admin, f.users.owner]) {
      const res = await post(user);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ kind: "lines", lines: ["Lobby"] });
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(await entries()).toBe(2);
  });
});

describe("what it answers", () => {
  it("404 for a node of another network, with nothing sent and nothing logged", async () => {
    const { createNetwork } = await import("@/lib/networks/network.service");
    const other = await createNetwork("Other", "other", f.users.outsider);
    const theirs = await activeCloudnetNode(other.id, "cn2");
    const res = await post(f.users.admin, { nodeId: theirs, command: "tasks list" });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "NODE_NOT_FOUND" });
    expect(cloudnet.command).not.toHaveBeenCalled();
    expect(await entries()).toBe(0);
  });

  it("why a command is refused, never cached", async () => {
    const rest = await post(f.users.admin, { nodeId: node, command: "REST user x" });
    expect(rest.status).toBe(400);
    expect(await rest.json()).toMatchObject({ code: "COMMAND_REFUSED", reason: "rest" });
    expect(rest.headers.get("cache-control")).toBe("no-store");
    const lines = await post(f.users.admin, { nodeId: node, command: "tasks list\nme" });
    expect(await lines.json()).toMatchObject({ code: "COMMAND_REFUSED", reason: "lines" });
    const none = await post(f.users.admin, { nodeId: node });
    expect([none.status, (await none.json()).code]).toEqual([400, "COMMAND_INVALID"]);
    cloudnet.online.value = false;
    const offline = await post(f.users.admin);
    expect([offline.status, (await offline.json()).code]).toEqual([409, "NODE_OFFLINE"]);
  });

  it("400 for a body that is no object, and the hint of a dialog command", async () => {
    for (const body of ["no json", "[]", "null", '"tasks list"']) expect((await post(f.users.admin, body)).status).toBe(400);
    expect(await entries()).toBe(0);
    const hint = await post(f.users.admin, { nodeId: node, command: "tasks setup" });
    expect(hint.status).toBe(200);
    expect(await hint.json()).toMatchObject({ kind: "hint", hint: { id: "tasks-setup" } });
  });

  it("a failure of the panel as a 500 without its text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const create = vi.spyOn(ProjectLogModel, "create").mockRejectedValue(new Error("mongodb://user:secret@db is down") as never);
    const res = await post(f.users.admin);
    create.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret");
    expect(cloudnet.command).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("429 past the limit of a minute, never cached", async () => {
    const answers: number[] = [];
    for (let i = 0; i < 61; i++) answers.push((await post(f.users.admin, { nodeId: node, command: "REST user x" })).status);
    expect(answers.slice(0, 60).every((status) => status === 400)).toBe(true);
    const res = await post(f.users.admin);
    expect([answers[60], res.status, (await res.json()).code]).toEqual([429, 429, "COMMAND_LIMIT"]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await entries()).toBe(60);
  });

  it("CloudNet's own error with its status and its words apart from the panel's text", async () => {
    cloudnet.command.mockImplementation(async (_n: string, _c: string, beforeSend?: () => Promise<void>) => {
      await beforeSend?.();
      throw new CloudnetAnswerError("CloudNet answered 500: boom", { status: 500, said: "boom" });
    });
    const res = await post(f.users.admin);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "CLOUDNET_ANSWER", answered: { status: 500, said: "boom" } });
  });

  it("the runner's own refusal with its code", async () => {
    cloudnet.command.mockRejectedValue(new HttpError(409, "This node's runner does not know the CloudNet console yet.", "RUNNER_TOO_OLD"));
    const res = await post(f.users.admin);
    expect([res.status, (await res.json()).code]).toEqual([409, "RUNNER_TOO_OLD"]);
  });
});
