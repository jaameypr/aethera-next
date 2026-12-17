import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";

// Who may not handle a server's files gets none of them, and nothing is
// done for them: on this machine no file is read or written; on a node no
// order is sent and no transfer opened. The rule is the same per server,
// wherever the server runs.

let mongo: MongoMemoryServer;
let root: string;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let outbox: typeof import("@/lib/nodes/outbox");
let presence: typeof import("@/lib/nodes/presence");
let bulk: typeof import("@/lib/nodes/bulk");

type Route = (req: NextRequest, ctx: { params: Promise<Record<string, unknown>> }) => Promise<Response>;
const routes: Record<string, Record<string, Route>> = {};

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-file-authz-"));
  process.env.AETHERA_DATA_DIR = root;

  await (await import("@/lib/db/connection")).connectDB();
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  outbox = await import("@/lib/nodes/outbox");
  presence = await import("@/lib/nodes/presence");
  bulk = await import("@/lib/nodes/bulk");

  routes.tree = (await import("@/app/api/servers/[id]/files/route")) as never;
  routes.file = (await import("@/app/api/servers/[id]/files/[...path]/route")) as never;
  routes.mods = (await import("@/app/api/servers/[id]/mods/route")) as never;
  routes.mod = (await import("@/app/api/servers/[id]/mods/[filename]/route")) as never;
  routes.plugins = (await import("@/app/api/servers/[id]/plugins/route")) as never;
  routes.plugin = (await import("@/app/api/servers/[id]/plugins/[filename]/route")) as never;
  routes.datapacks = (await import("@/app/api/servers/[id]/datapacks/route")) as never;
  routes.datapack = (await import("@/app/api/servers/[id]/datapacks/[filename]/route")) as never;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

beforeEach(async () => {
  await UserModel.deleteMany({});
  await ProjectModel.deleteMany({});
  await ServerModel.deleteMany({});
  await NodeModel.deleteMany({});
  outbox.dropAll();
  presence.forgetAll();
});

async function seed() {
  const ownerId = new mongoose.Types.ObjectId();
  const memberId = new mongoose.Types.ObjectId();
  for (const [id, name] of [
    [ownerId, "owner"],
    [memberId, "member"],
  ] as const) {
    await UserModel.create({ _id: id, username: name, email: `${name}@test.com`, passwordHash: "x", roles: [] });
  }
  await ProjectModel.create({ name: "Proj", key: "proj", owner: ownerId, members: [{ userId: memberId, role: "member" }] });
  const node = await NodeModel.create({ name: "berlin", state: "active", createdBy: ownerId });
  const nodeId = node._id.toString();
  presence.touch(nodeId);

  // What the member may do: run and set up the server, not handle its files.
  const access = [{ userId: memberId, permissions: ["server.console", "server.settings"] }];
  const base = {
    name: "MC",
    projectKey: "proj",
    runtime: "minecraft" as const,
    image: "itzg/minecraft-server",
    tag: "stable",
    memory: 2048,
    status: "stopped" as const,
    access,
  };
  const local = await ServerModel.create({ ...base, identifier: "here", port: 25565 });
  const onNode = await ServerModel.create({ ...base, identifier: "there", port: 25566, host: nodeId });

  // The local server's folder, with something in it.
  const dir = path.join(root, "proj-here");
  await mkdir(path.join(dir, "mods"), { recursive: true });
  await writeFile(path.join(dir, "server.properties"), "motd=secret");
  await writeFile(path.join(dir, "mods", "a.jar"), "jar");

  const { token: member } = await signAccessToken(memberId.toString(), []);
  const { token: owner } = await signAccessToken(ownerId.toString(), []);
  return { local: String(local._id), onNode: String(onNode._id), nodeId, dir, member, owner, ownerId: ownerId.toString() };
}

function req(url: string, token: string, init: { method?: string; body?: BodyInit; type?: string } = {}) {
  return new NextRequest(`http://localhost${url}`, {
    method: init.method ?? "GET",
    headers: { Cookie: `access_token=${token}`, ...(init.type ? { "Content-Type": init.type } : {}) },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

function upload(name: string): FormData {
  const form = new FormData();
  form.append("file", new File(["bytes"], name));
  return form;
}

/** Every call of the file manager and the add-ons, as the member makes it. */
function calls(id: string, token: string): [string, () => Promise<Response>][] {
  const p = (params: Record<string, unknown>) => ({ params: Promise.resolve({ id, ...params }) });
  const json = (body: unknown) => ({ body: JSON.stringify(body), type: "application/json" });
  return [
    ["tree", () => routes.tree.GET(req(`/api/servers/${id}/files`, token), p({}))],
    ["read", () => routes.file.GET(req(`/api/servers/${id}/files/server.properties`, token), p({ path: ["server.properties"] }))],
    [
      "download check",
      () =>
        routes.file.GET(req(`/api/servers/${id}/files/server.properties?download=check`, token), p({ path: ["server.properties"] })),
    ],
    [
      "download",
      () =>
        routes.file.GET(req(`/api/servers/${id}/files/server.properties?download=true`, token), p({ path: ["server.properties"] })),
    ],
    [
      "write",
      () =>
        routes.file.PUT(
          req(`/api/servers/${id}/files/server.properties`, token, { method: "PUT", ...json({ content: "motd=mine" }) }),
          p({ path: ["server.properties"] }),
        ),
    ],
    ["delete", () => routes.file.DELETE(req(`/api/servers/${id}/files/server.properties`, token, { method: "DELETE" }), p({ path: ["server.properties"] }))],
    [
      "upload",
      () => routes.file.POST(req(`/api/servers/${id}/files/x.txt`, token, { method: "POST", body: upload("x.txt") }), p({ path: ["x.txt"] })),
    ],
    ["mods", () => routes.mods.GET(req(`/api/servers/${id}/mods`, token), p({}))],
    ["mod upload", () => routes.mods.POST(req(`/api/servers/${id}/mods`, token, { method: "POST", body: upload("b.jar") }), p({}))],
    ["mod delete", () => routes.mod.DELETE(req(`/api/servers/${id}/mods/a.jar`, token, { method: "DELETE" }), p({ filename: "a.jar" }))],
    [
      "mod disable",
      () =>
        routes.mod.PATCH(req(`/api/servers/${id}/mods/a.jar`, token, { method: "PATCH", ...json({ enabled: false }) }), p({ filename: "a.jar" })),
    ],
    ["plugins", () => routes.plugins.GET(req(`/api/servers/${id}/plugins`, token), p({}))],
    ["plugin delete", () => routes.plugin.DELETE(req(`/api/servers/${id}/plugins/a.jar`, token, { method: "DELETE" }), p({ filename: "a.jar" }))],
    ["datapacks", () => routes.datapacks.GET(req(`/api/servers/${id}/datapacks`, token), p({}))],
    [
      "datapack delete",
      () => routes.datapack.DELETE(req(`/api/servers/${id}/datapacks/a.zip`, token, { method: "DELETE" }), p({ filename: "a.zip" })),
    ],
  ];
}

describe("a download of a server's file", () => {
  it("is never taken for anything but a download by the browser, a file or a folder's zip", async () => {
    const s = await seed();
    const p = (path: string[]) => ({ params: Promise.resolve({ id: s.local, path }) });
    const file = await routes.file.GET(req(`/api/servers/${s.local}/files/server.properties?download=true`, s.owner), p(["server.properties"]));
    expect(file.status).toBe(200);
    expect(file.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(file.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(await file.text()).toBe("motd=secret");

    const zip = await routes.file.GET(req(`/api/servers/${s.local}/files/mods?download=true`, s.owner), p(["mods"]));
    expect(zip.status).toBe(200);
    expect(zip.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(zip.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    await zip.arrayBuffer();
  });
});

describe("asking whether a download may start", () => {
  const check = (id: string, token: string) =>
    routes.file.GET(req(`/api/servers/${id}/files/server.properties?download=check`, token), {
      params: Promise.resolve({ id, path: ["server.properties"] }),
    });

  it("says yes on this machine", async () => {
    const s = await seed();
    const res = await check(s.local, s.owner);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("says why not on a node, and reserves nothing and asks the node nothing", async () => {
    const s = await seed();
    const transfer = await import("@/lib/nodes/transfer");
    transfer.forgetTransfers();
    expect((await check(s.onNode, s.owner)).status).toBe(200);

    // The owner has two downloads open already, of other servers.
    const open = ["x", "y"].map((serverId) =>
      transfer.receiveFromNode(s.nodeId, { maxBytes: 1024 }, { kind: "user-download", userId: s.ownerId, serverId }),
    );
    const res = await check(s.onNode, s.owner);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/try again when a download has finished/);
    expect(bulk.transferCount(s.nodeId)).toBe(2);
    expect(outbox.pendingCount(s.nodeId)).toBe(0);

    open[0].close();
    expect((await check(s.onNode, s.owner)).status).toBe(200);
    expect(bulk.transferCount(s.nodeId)).toBe(1);
    transfer.forgetTransfers();
  });

  it("says the node cannot be reached when it is away", async () => {
    const s = await seed();
    presence.forgetAll();
    const res = await check(s.onNode, s.owner);
    expect(res.status).toBe(503);
  });
});

describe("a user without the file permission", () => {
  it("gets no file of a server on this machine, and nothing there changes", async () => {
    const s = await seed();
    for (const [what, call] of calls(s.local, s.member)) {
      const res = await call();
      expect(res.status, what).toBe(403);
      expect(await res.text(), what).not.toContain("secret");
    }
    expect(await readFile(path.join(s.dir, "server.properties"), "utf-8")).toBe("motd=secret");
    expect((await readdir(s.dir)).sort()).toEqual(["mods", "server.properties"]);
    expect(await readdir(path.join(s.dir, "mods"))).toEqual(["a.jar"]);
  });

  it("gets no file of a server on a node, and nothing is asked of the node", async () => {
    const s = await seed();
    for (const [what, call] of calls(s.onNode, s.member)) {
      const res = await call();
      expect(res.status, what).toBe(403);
      expect(outbox.pendingCount(s.nodeId), what).toBe(0);
      expect(bulk.transferCount(s.nodeId), what).toBe(0);
    }
  });

  it("is told so, where the owner's same call goes to the node", async () => {
    const s = await seed();
    const [, ownerTree] = calls(s.onNode, s.owner)[0];
    const asked = ownerTree();
    await expect.poll(() => outbox.pendingCount(s.nodeId)).toBe(1);
    outbox.dropAll();
    expect((await asked).status).not.toBe(403);
  });
});
