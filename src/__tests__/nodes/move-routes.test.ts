import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// Who may move a server, confirm or go back (the project's owner or an
// admin; a confirmation also its starter), and who may empty a host
// (nodes.manage). Every refusal leaves everything as it was: no move is
// started and nothing is deleted.

vi.mock("@/lib/services/server-move.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/services/server-move.service")>();
  // A move that passed every check is not run here: its steps are move-server.test's.
  return {
    ...real,
    beginMove: vi.fn(async () => ({ move: { _id: new mongoose.Types.ObjectId() }, done: Promise.resolve() })),
    // What the route hands on, seen as it is handed on.
    requestMove: vi.fn(real.requestMove),
  };
});

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ServerMoveModel: typeof import("@/lib/db/models/server-move").ServerMoveModel;
let HostEmptyRunModel: typeof import("@/lib/db/models/host-empty-run").HostEmptyRunModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let createUser: typeof import("@/lib/services/user.service").createUser;
let moves: typeof import("@/lib/services/server-move.service");

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  await (await import("@/lib/db/connection")).connectDB();
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ServerMoveModel = (await import("@/lib/db/models/server-move")).ServerMoveModel;
  HostEmptyRunModel = (await import("@/lib/db/models/host-empty-run")).HostEmptyRunModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  createUser = (await import("@/lib/services/user.service")).createUser;
  moves = await import("@/lib/services/server-move.service");
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let n = 0;
async function userWith(permissions: { name: string; allow: boolean }[] = []) {
  const { user } = await createUser({
    username: `mover${++n}`,
    email: `mover${n}@test.com`,
    password: "password123",
    roles: [],
    permissions,
  });
  const { token } = await signAccessToken(user._id.toString(), []);
  return { id: user._id.toString(), headers: { cookie: `access_token=${token}`, "content-type": "application/json" } };
}

function req(path: string, method: string, headers: Record<string, string> = {}, body?: unknown) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as never;

async function until<T>(check: () => Promise<T | null | undefined>, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

let owner: Awaited<ReturnType<typeof userWith>>;
let admin: Awaited<ReturnType<typeof userWith>>;
let manager: Awaited<ReturnType<typeof userWith>>;
let stranger: Awaited<ReturnType<typeof userWith>>;
let serverId: string;
let nodeId: string;

beforeEach(async () => {
  for (const model of [UserModel, NodeModel, ServerModel, ProjectModel, ServerMoveModel, HostEmptyRunModel]) {
    await (model as unknown as mongoose.Model<unknown>).deleteMany({});
  }
  vi.mocked(moves.beginMove).mockClear();
  vi.mocked(moves.requestMove).mockClear();
  owner = await userWith();
  admin = await userWith();
  manager = await userWith();
  stranger = await userWith([{ name: "admin.users", allow: true }]);
  await ProjectModel.create({
    name: "Proj",
    key: "proj",
    owner: owner.id,
    members: [
      { userId: admin.id, role: "admin" },
      { userId: manager.id, role: "manager" },
    ],
  });
  const server = await ServerModel.create({
    name: "Server",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 1024,
    status: "stopped",
    access: [{ userId: manager.id, permissions: ["server.start"] }],
  });
  serverId = server._id.toString();
  nodeId = (await NodeModel.create({ name: "berlin", state: "active", createdBy: owner.id }))._id.toString();
});

/** A move that ended, waiting for a confirmation. */
async function movedRecord(startedBy: string) {
  return ServerMoveModel.create({
    serverId,
    projectKey: "proj",
    identifier: "mc",
    serverName: "Server",
    from: nodeId,
    to: "local",
    startedBy,
    state: "moved",
    step: "done",
    asideOnSource: true,
  });
}

describe("moving a server", () => {
  const move = () => import("@/app/api/servers/[id]/move/route");

  it("needs a session", async () => {
    const { GET, POST } = await move();
    expect((await GET(req(`/api/servers/${serverId}/move`, "GET"), ctx({ id: serverId }))).status).toBe(401);
    expect((await POST(req(`/api/servers/${serverId}/move`, "POST", {}, { to: nodeId }), ctx({ id: serverId }))).status).toBe(401);
    expect(moves.beginMove).not.toHaveBeenCalled();
  });

  it("is refused to a member who is not the project's owner or admin, and to anyone else", async () => {
    const { POST } = await move();
    for (const who of [manager, stranger]) {
      const res = await POST(req(`/api/servers/${serverId}/move`, "POST", who.headers, { to: nodeId }), ctx({ id: serverId }));
      expect(res.status).toBe(403);
    }
    expect(moves.beginMove).not.toHaveBeenCalled();
  });

  it("is shown only to who may see the server", async () => {
    const { GET } = await move();
    expect((await GET(req(`/api/servers/${serverId}/move`, "GET", stranger.headers), ctx({ id: serverId }))).status).toBe(403);
    const res = await GET(req(`/api/servers/${serverId}/move`, "GET", manager.headers), ctx({ id: serverId }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ move: null });
  });

  it("checks what it is asked: a host, a warning of at most five minutes, a port, nothing else", async () => {
    const { POST } = await move();
    const post = (body: unknown) =>
      POST(req(`/api/servers/${serverId}/move`, "POST", owner.headers, body), ctx({ id: serverId }));
    expect((await post("not json")).status).toBe(400);
    expect((await post([nodeId])).status).toBe(400);
    expect((await post({ to: "../etc" })).status).toBe(400);
    expect((await post({ to: new mongoose.Types.ObjectId().toString() })).status).toBe(400);
    expect((await post({ to: nodeId, extra: 1 })).status).toBe(400);
    expect((await post({ to: nodeId, warnSeconds: "30" })).status).toBe(400);
    expect((await post({ to: nodeId, warnSeconds: 301 })).status).toBe(400);
    expect((await post({ to: nodeId, warnSeconds: -1 })).status).toBe(400);
    expect((await post({ to: nodeId, port: 0 })).status).toBe(400);
    expect((await post({ to: nodeId, port: "25566" })).status).toBe(400);
    expect((await post({ to: nodeId, route: { name: "-x" } })).status).toBe(400);
    expect(moves.beginMove).not.toHaveBeenCalled();
  });

  it("takes the name a server reached by name gets on the target, and refuses one that is no name", async () => {
    const { POST } = await move();
    const post = (body: unknown) =>
      POST(req(`/api/servers/${serverId}/move`, "POST", owner.headers, body), ctx({ id: serverId }));
    vi.mocked(moves.requestMove).mockResolvedValueOnce({ id: "m1" } as never);
    expect((await post({ to: nodeId, route: { name: " Lobby " } })).status).toBe(202);
    expect(vi.mocked(moves.requestMove).mock.calls[0]).toEqual([
      serverId,
      nodeId,
      owner.id,
      expect.objectContaining({ route: { name: " Lobby " } }),
    ]);
    for (const route of [{ name: "-x" }, { name: "" }, { name: 7 }, "lobby", null, [], { name: "a", extra: 1 }]) {
      const res = await post({ to: nodeId, route });
      expect(res.status).toBe(400);
    }
    expect((await (await post({ to: nodeId, route: { name: "a.b" } })).json()).code).toBe("ROUTE_NAME_INVALID");
    expect(moves.beginMove).not.toHaveBeenCalled();
  });

  it("says, before a move, what players would type after it, to who may move the server", async () => {
    const { GET } = await move();
    await NodeModel.updateOne({ _id: nodeId }, { $set: { playersDomain: "berlin.example.com", address: "10.0.0.9" } });
    await ServerModel.updateOne({ _id: serverId }, { $set: { route: { name: "lobby" }, routeKey: "local:lobby" } });
    const ask = (who: { headers: Record<string, string> }, query: string) =>
      GET(req(`/api/servers/${serverId}/move?${query}`, "GET", who.headers), ctx({ id: serverId }));

    const res = await ask(owner, `to=${nodeId}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      move: null,
      preview: {
        address: { before: null, after: "lobby.berlin.example.com" },
        target: { routing: "on", nameTaken: false },
      },
    });
    const named = await (await ask(admin, `to=${nodeId}&name=Hub`)).json();
    expect(named.preview.address.after).toBe("hub.berlin.example.com");
    expect((await ask(manager, `to=${nodeId}`)).status).toBe(403);
    expect((await ask(owner, "to=../etc")).status).toBe(400);
    expect((await ask(owner, `to=${nodeId}&name=-x`)).status).toBe(400);
    expect((await ask(owner, `to=${nodeId}&port=x`)).status).toBe(400);
    // Without a target: the move as before, for whoever may see the server.
    expect(await (await ask(manager, "")).json()).toEqual({ move: null });
  });

  it("goes only onto a node open to the project, and only while it is online", async () => {
    const { POST } = await move();
    const post = () => POST(req(`/api/servers/${serverId}/move`, "POST", admin.headers, { to: nodeId }), ctx({ id: serverId }));
    await NodeModel.updateOne({ _id: nodeId }, { $set: { allowedProjects: ["other"] } });
    expect((await post()).status).toBe(403);
    await NodeModel.updateOne({ _id: nodeId }, { $set: { allowedProjects: null } });
    expect((await post()).status).toBe(503);
    expect(moves.beginMove).not.toHaveBeenCalled();
  });

  it("of a server that is not there is 404", async () => {
    const { POST } = await move();
    const id = new mongoose.Types.ObjectId().toString();
    expect((await POST(req(`/api/servers/${id}/move`, "POST", owner.headers, { to: nodeId }), ctx({ id }))).status).toBe(404);
  });
});

describe("confirming a move and going back", () => {
  const confirm = () => import("@/app/api/servers/[id]/move/confirm/route");
  const revert = () => import("@/app/api/servers/[id]/move/revert/route");

  it("is refused to a member who neither started it nor is the project's owner or admin", async () => {
    await movedRecord(admin.id);
    const c = await (await confirm()).POST(req(`/api/servers/${serverId}/move/confirm`, "POST", manager.headers), ctx({ id: serverId }));
    expect(c.status).toBe(403);
    const r = await (await revert()).POST(
      req(`/api/servers/${serverId}/move/revert`, "POST", manager.headers, { understood: true }),
      ctx({ id: serverId }),
    );
    expect(r.status).toBe(403);
    expect((await ServerMoveModel.findOne({ serverId }).lean())?.state).toBe("moved");
  });

  it("is refused to its starter once they are no longer the project's owner or admin", async () => {
    await movedRecord(manager.id);
    const c = await (await confirm()).POST(req(`/api/servers/${serverId}/move/confirm`, "POST", manager.headers), ctx({ id: serverId }));
    expect(c.status).toBe(403);
    const r = await (await revert()).POST(
      req(`/api/servers/${serverId}/move/revert`, "POST", manager.headers, { understood: true }),
      ctx({ id: serverId }),
    );
    expect(r.status).toBe(403);
    expect((await ServerMoveModel.findOne({ serverId }).lean())?.state).toBe("moved");
  });

  it("of a run of \"empty this host\" may be confirmed with nodes.manage, not without", async () => {
    const record = await movedRecord(owner.id);
    await ServerMoveModel.updateOne({ _id: record._id }, { $set: { runId: new mongoose.Types.ObjectId() } });
    const manage = await userWith([{ name: "nodes.manage", allow: true }]);
    const post = (who: { headers: Record<string, string> }) =>
      confirm().then((r) => r.POST(req(`/api/servers/${serverId}/move/confirm`, "POST", who.headers), ctx({ id: serverId })));
    expect((await post(stranger)).status).toBe(403);
    // Past the check: the node with the copy is offline here.
    expect((await post(manage)).status).toBe(503);
    expect((await ServerMoveModel.findById(record._id).lean())?.state).toBe("moved");
  });

  it("needs a session", async () => {
    await movedRecord(owner.id);
    expect((await (await confirm()).POST(req(`/api/servers/${serverId}/move/confirm`, "POST"), ctx({ id: serverId }))).status).toBe(401);
    expect((await ServerMoveModel.findOne({ serverId }).lean())?.state).toBe("moved");
  });

  it("is refused while the move is under way, and after it failed", async () => {
    const record = await movedRecord(owner.id);
    for (const state of ["moving", "failed", "confirmed"]) {
      await ServerMoveModel.updateOne({ _id: record._id }, { $set: { state } });
      const res = await (await confirm()).POST(req(`/api/servers/${serverId}/move/confirm`, "POST", owner.headers), ctx({ id: serverId }));
      expect(res.status).toBe(409);
      expect((await ServerMoveModel.findById(record._id).lean())?.state).toBe(state);
    }
  });

  it("is refused while the host with the copy is offline", async () => {
    await movedRecord(owner.id);
    const res = await (await confirm()).POST(req(`/api/servers/${serverId}/move/confirm`, "POST", owner.headers), ctx({ id: serverId }));
    expect(res.status).toBe(503);
    expect((await ServerMoveModel.findOne({ serverId }).lean())?.state).toBe("moved");
  });

  it("is given up only with nodes.manage, and only while it keeps failing", async () => {
    const giveUp = () => import("@/app/api/servers/[id]/move/give-up/route");
    const post = (who?: { headers: Record<string, string> }) =>
      giveUp().then((r) => r.POST(req(`/api/servers/${serverId}/move/give-up`, "POST", who?.headers), ctx({ id: serverId })));
    const record = await movedRecord(owner.id);
    await ServerMoveModel.updateOne(
      { _id: record._id },
      { $set: { state: "confirming", error: "Input/output error", errorCode: "MOVE_HOST_ERROR" } },
    );
    expect((await post()).status).toBe(401);
    // The project's owner and admin are not enough: what is left is an admin's to remove by hand.
    expect((await post(owner)).status).toBe(403);
    expect((await post(admin)).status).toBe(403);
    expect((await ServerMoveModel.findById(record._id).lean())?.state).toBe("confirming");

    const manage = await userWith([{ name: "nodes.manage", allow: true }]);
    const missing = new mongoose.Types.ObjectId().toString();
    expect(
      (await (await giveUp()).POST(req(`/api/servers/${missing}/move/give-up`, "POST", manage.headers), ctx({ id: missing })))
        .status,
    ).toBe(404);
    const res = await post(manage);
    expect(res.status).toBe(202);
    expect((await res.json()).move).toMatchObject({ state: "confirmed", givenUp: { host: { id: nodeId } } });
    // Nothing is left to give up.
    expect((await post(manage)).status).toBe(409);

    // A move that does not keep failing is not given up.
    await ServerMoveModel.updateOne({ _id: record._id }, { $set: { state: "confirming" }, $unset: { error: 1, givenUp: 1 } });
    expect((await post(manage)).status).toBe(409);
    expect((await ServerMoveModel.findById(record._id).lean())?.state).toBe("confirming");
  });

  it("has the folder on the target set aside anyway only with nodes.manage, and only after it lost the move's mark", async () => {
    const markAgain = () => import("@/app/api/servers/[id]/move/mark-again/route");
    const post = (who?: { headers: Record<string, string> }) =>
      markAgain().then((r) => r.POST(req(`/api/servers/${serverId}/move/mark-again`, "POST", who?.headers), ctx({ id: serverId })));
    // Going back from the panel's machine stopped there: its folder lost the move's mark.
    const record = await movedRecord(owner.id);
    await ServerMoveModel.updateOne(
      { _id: record._id },
      {
        $set: {
          from: nodeId,
          to: "local",
          state: "reverting",
          step: "revertSettingAside",
          asideOnSource: false,
          error: "The folder is not this move's: it holds no mark of a move",
          errorCode: "MOVE_MARK_MISSING",
          errorParams: { host: "local" },
        },
      },
    );
    const local = (await import("@/lib/hosts")).getLocalHost().transfer;
    const marked = vi.spyOn(local, "markServer").mockResolvedValue(undefined);
    const setAside = vi.spyOn(local, "setAside").mockResolvedValue(undefined);
    const asideSize = vi.spyOn(local, "asideSize").mockResolvedValue(1);
    try {
      expect((await post()).status).toBe(401);
      for (const who of [owner, admin]) expect((await post(who)).status).toBe(403);
      expect(marked).not.toHaveBeenCalled();

      const manage = await userWith([{ name: "nodes.manage", allow: true }]);
      const missing = new mongoose.Types.ObjectId().toString();
      expect(
        (await (await markAgain()).POST(req(`/api/servers/${missing}/move/mark-again`, "POST", manage.headers), ctx({ id: missing })))
          .status,
      ).toBe(404);
      // Not for another reason, nor while the target cannot be reached.
      await ServerMoveModel.updateOne({ _id: record._id }, { $set: { errorCode: "NOT_THE_MOVES_FOLDER" } });
      expect((await post(manage)).status).toBe(409);
      await ServerMoveModel.updateOne({ _id: record._id }, { $set: { errorCode: "MOVE_MARK_MISSING", to: nodeId } });
      expect((await post(manage)).status).toBe(503);
      expect(marked).not.toHaveBeenCalled();

      await ServerMoveModel.updateOne({ _id: record._id }, { $set: { to: "local" } });
      const res = await post(manage);
      expect(res.status).toBe(202);
      expect((await res.json()).move).toMatchObject({ state: "reverting", step: "revertSettingAside" });
      expect(marked).toHaveBeenCalledWith(record._id.toString(), { id: serverId, projectKey: "proj", identifier: "mc" });
      // Going back goes on: the folder is set aside, and it ends.
      await until(async () => (await ServerMoveModel.findById(record._id).lean())?.state === "reverted");
      expect(setAside).toHaveBeenCalledWith(record._id.toString(), "proj-mc");
      expect((await post(manage)).status).toBe(409);
    } finally {
      for (const spy of [marked, setAside, asideSize]) spy.mockRestore();
    }
  });

  it("goes back only when the user said they understood", async () => {
    await movedRecord(owner.id);
    for (const body of [undefined, {}, { understood: "yes" }]) {
      const res = await (await revert()).POST(
        req(`/api/servers/${serverId}/move/revert`, "POST", owner.headers, body),
        ctx({ id: serverId }),
      );
      expect(res.status).toBe(400);
    }
    expect((await ServerMoveModel.findOne({ serverId }).lean())?.state).toBe("moved");
  });
});

describe("emptying a host", () => {
  const empty = () => import("@/app/api/nodes/[id]/empty/route");
  const stop = () => import("@/app/api/nodes/[id]/empty/stop/route");
  const confirmRun = () => import("@/app/api/nodes/[id]/empty/confirm/route");

  it("needs nodes.manage, also from a project's owner", async () => {
    for (const who of [owner, stranger]) {
      expect((await (await empty()).GET(req(`/api/nodes/${nodeId}/empty`, "GET", who.headers), ctx({ id: nodeId }))).status).toBe(403);
      expect(
        (await (await empty()).POST(req(`/api/nodes/${nodeId}/empty`, "POST", who.headers, { to: "local" }), ctx({ id: nodeId }))).status,
      ).toBe(403);
      expect((await (await stop()).POST(req(`/api/nodes/${nodeId}/empty/stop`, "POST", who.headers), ctx({ id: nodeId }))).status).toBe(403);
      expect(
        (await (await confirmRun()).POST(req(`/api/nodes/${nodeId}/empty/confirm`, "POST", who.headers), ctx({ id: nodeId }))).status,
      ).toBe(403);
    }
    expect(await HostEmptyRunModel.countDocuments()).toBe(0);
  });

  it("checks its hosts: known, two different ones, both online", async () => {
    const manage = await userWith([{ name: "nodes.manage", allow: true }]);
    const post = (id: string, body: unknown) => empty().then((r) => r.POST(req(`/api/nodes/${id}/empty`, "POST", manage.headers, body), ctx({ id })));
    expect((await post("../x", { to: "local" })).status).toBe(400);
    expect((await post(nodeId, { to: nodeId })).status).toBe(400);
    expect((await post(nodeId, { to: "local", extra: true })).status).toBe(400);
    expect((await post(nodeId, { to: new mongoose.Types.ObjectId().toString() })).status).toBe(400);
    expect((await post(nodeId, { to: "local" })).status).toBe(503);
    expect(await HostEmptyRunModel.countDocuments()).toBe(0);

    const shown = await (await empty()).GET(req(`/api/nodes/local/empty`, "GET", manage.headers), ctx({ id: "local" }));
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({ run: null });
  });

  it("is confirmed only once it has ended; what waits for an offline host is listed, not removed", async () => {
    const manage = await userWith([{ name: "nodes.manage", allow: true }]);
    const run = await HostEmptyRunModel.create({
      from: nodeId,
      to: "local",
      startedBy: manage.id,
      state: "running",
      items: [
        {
          kind: "backup",
          refId: new mongoose.Types.ObjectId(),
          name: "Server (backup.tar.gz)",
          state: "moved",
          fromPath: `nodes/${nodeId}/${new mongoose.Types.ObjectId().toString()}/backup.tar.gz`,
        },
      ],
    });
    const post = () => confirmRun().then((r) => r.POST(req(`/api/nodes/${nodeId}/empty/confirm`, "POST", manage.headers), ctx({ id: nodeId })));
    expect((await post()).status).toBe(409);
    await HostEmptyRunModel.updateOne({ _id: run._id }, { $set: { state: "done" } });
    expect((await post()).status).toBe(200);
    // The node is offline here: the archive waits, and the run can be confirmed again.
    const after = await until(async () => {
      const now = await HostEmptyRunModel.findById(run._id).lean();
      return now?.state === "done" ? now : null;
    });
    expect(after.items[0].removed).toBeFalsy();
    expect(after.items[0].confirmBlocked).toMatchObject({ code: "HOST_UNREACHABLE" });
  });
});

describe("the follow-ups of a move (#69)", () => {
  const giveUpWait = () => import("@/app/api/servers/[id]/move/give-up-wait/route");
  const targetBackups = () => import("@/app/api/servers/[id]/move/target-backups/route");
  const portPick = () => import("@/app/api/nodes/[id]/empty/port/route");

  it("stops waiting for a cleanup only with nodes.manage, and only while its host cannot be reached", async () => {
    const post = (who?: { headers: Record<string, string> }, id = serverId) =>
      giveUpWait().then((r) => r.POST(req(`/api/servers/${id}/move/give-up-wait`, "POST", who?.headers), ctx({ id })));
    const record = await movedRecord(owner.id);
    // Its source (the node, offline here) still owes setting its folder aside.
    await ServerMoveModel.updateOne({ _id: record._id }, { $set: { asideOnSource: false, pending: ["setAside"] } });
    expect((await post()).status).toBe(401);
    // The project's owner and admin are not enough: what is left is an admin's to remove by hand.
    expect((await post(owner)).status).toBe(403);
    expect((await post(admin)).status).toBe(403);
    expect((await ServerMoveModel.findById(record._id).lean())?.pending).toEqual(["setAside"]);

    const manage = await userWith([{ name: "nodes.manage", allow: true }]);
    expect((await post(manage, new mongoose.Types.ObjectId().toString())).status).toBe(404);
    const res = await post(manage);
    expect(res.status).toBe(200);
    expect((await res.json()).move).toMatchObject({
      state: "moved",
      waitGivenUp: [{ cleanup: "setAside", host: { id: nodeId }, folder: "proj-mc", archives: [] }],
    });
    const after = await ServerMoveModel.findById(record._id).lean();
    expect(after?.pending).toEqual([]);
    expect(after?.state).toBe("moved");
    // Nothing is left to stop waiting for.
    expect((await post(manage)).status).toBe(409);
  });

  it("decides on the backups made on the target only for who may confirm, with an action it knows", async () => {
    const post = (who: { headers: Record<string, string> } | undefined, body: unknown) =>
      targetBackups().then((r) =>
        r.POST(req(`/api/servers/${serverId}/move/target-backups`, "POST", who?.headers, body), ctx({ id: serverId })),
      );
    // Without any move: who may not decide hears 403, not whether it has one (sec 3).
    expect((await post(stranger, { action: "keep" })).status).toBe(403);
    expect((await post(manager, { action: "back" })).status).toBe(403);
    expect((await post(owner, { action: "keep" })).status).toBe(409);
    // Gone back from the panel's machine (its target) to the node.
    const record = await movedRecord(owner.id);
    await ServerMoveModel.updateOne({ _id: record._id }, { $set: { state: "reverted" } });
    // Where going back put it.
    await ServerModel.updateOne({ _id: serverId }, { $set: { host: nodeId } });
    const BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
    await BackupModel.deleteMany({});
    expect((await post(undefined, { action: "keep" })).status).toBe(401);
    expect((await post(manager, { action: "keep" })).status).toBe(403);
    expect((await post(stranger, { action: "back" })).status).toBe(403);
    expect((await post(owner, { action: "drop" })).status).toBe(400);
    // None were made there: there is nothing to decide.
    expect((await post(owner, { action: "keep" })).status).toBe(409);

    await BackupModel.create({
      serverId,
      name: "made there",
      filename: "made-there.tar.gz",
      path: `${serverId}/made-there.tar.gz`,
      size: 10,
      components: ["world"],
      status: "completed",
      strategy: "sync",
      createdBy: owner.id,
    });
    // Moving them back needs both hosts: the node is offline here.
    expect((await post(admin, { action: "back" })).status).toBe(503);
    expect((await ServerMoveModel.findById(record._id).lean())?.targetBackupsKept).toBeFalsy();
    const kept = await post(admin, { action: "keep" });
    expect(kept.status).toBe(200);
    expect((await kept.json()).move.targetBackups).toBeNull();
    expect((await ServerMoveModel.findById(record._id).lean())?.targetBackupsKept).toBe(true);
    // The backup stays where it was made.
    expect(await BackupModel.countDocuments({ host: { $in: [null, "local"] } })).toBe(1);
    expect((await post(admin, { action: "keep" })).status).toBe(409);
  });

  it("moves a server the run skipped for its game port with another port only with nodes.manage, after the run ended", async () => {
    const manage = await userWith([{ name: "nodes.manage", allow: true }]);
    const post = (who: { headers: Record<string, string> }, body: unknown) =>
      portPick().then((r) => r.POST(req(`/api/nodes/${nodeId}/empty/port`, "POST", who.headers, body), ctx({ id: nodeId })));
    const run = await HostEmptyRunModel.create({
      from: nodeId,
      to: "local",
      startedBy: manage.id,
      state: "running",
      items: [
        {
          kind: "server",
          refId: serverId,
          name: "Server",
          state: "skipped",
          reason: "Port 25565 is taken on the target",
          reasonCode: "PORT_IN_USE",
          reasonParams: { port: 25565, kind: "game", free: 25566 },
        },
      ],
    });
    for (const who of [owner, stranger]) expect((await post(who, { serverId, port: 25566 })).status).toBe(403);
    // Not while the run goes on: it may still move it.
    expect((await post(manage, { serverId, port: 25566 })).status).toBe(409);
    await HostEmptyRunModel.updateOne({ _id: run._id }, { $set: { state: "done" } });
    expect((await post(manage, { serverId })).status).toBe(400);
    expect((await post(manage, { serverId, port: 70000 })).status).toBe(400);
    expect((await post(manage, { serverId: new mongoose.Types.ObjectId().toString(), port: 25566 })).status).toBe(409);
    // Not a server that is not on the run's host (any more): as the run checks it (sec 2).
    const notThere = await post(manage, { serverId, port: 25566 });
    expect(notThere.status).toBe(409);
    expect((await notThere.json()).code).toBe("NOT_ON_HOST");
    expect(moves.beginMove).not.toHaveBeenCalled();

    await ServerModel.updateOne({ _id: serverId }, { $set: { host: nodeId } });
    const res = await post(manage, { serverId, port: 25566 });
    expect(res.status).toBe(202);
    const [asked] = vi.mocked(moves.beginMove).mock.calls;
    expect(asked.slice(0, 3)).toEqual([serverId, "local", manage.id]);
    expect(String(asked[3]?.runId)).toBe(run._id.toString());
    expect(asked[3]?.port).toBe(25566);
    const item = await until(async () => {
      const now = (await HostEmptyRunModel.findById(run._id).lean())?.items[0];
      return now?.state !== "moving" ? now : null;
    });
    // The move here is a stand-in that wrote no record: the item says it failed, with why.
    expect(item).toMatchObject({ state: "failed", reasonCode: "MOVE_FAILED" });
    // It is no longer an item skipped for its port.
    expect((await post(manage, { serverId, port: 25566 })).status).toBe(409);
  });
});
