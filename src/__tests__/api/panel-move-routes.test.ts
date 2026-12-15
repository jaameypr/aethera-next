import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { openAnnouncement } from "@/host/protocol/messages";

// Admin → System → Move this panel: the checks, what travels, preparing (the
// panel goes into maintenance, a new address is announced to the nodes),
// cancelling, and the report after a restore. Every route needs admin.system.

const sent: { nodeId: string; type: string; args: Record<string, unknown> }[] = [];
const refusing = new Set<string>();
vi.mock("@/lib/nodes/outbox", () => ({
  sendOrder: vi.fn(async (nodeId: string, type: string, args: Record<string, unknown>) => {
    sent.push({ nodeId, type, args });
    if (refusing.has(nodeId)) throw new Error("The node cannot be reached");
    return null;
  }),
}));
const online = new Set<string>();
const hooks: ((nodeId: string) => Promise<void> | void)[] = [];
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return {
    isOnline: (id: string) => online.has(id),
    // Registered with the real presence too, so a hook is called for the roles it names (hooksFor).
    onNodeConnected: (...args: Parameters<typeof real.onNodeConnected>) => {
      hooks.push(args[0]);
      return real.onNodeConnected(...args);
    },
  };
});

/** The hooks the real presence calls when a runner of `role` connects. */
function hooksFor(role: "servers" | "cloudnet"): ((nodeId: string) => Promise<void> | void)[] {
  const registered = globalThis.aetheraRunnerPresence?.connectHooks ?? new Set();
  return [...(registered as Set<{ hook: (nodeId: string) => Promise<void> | void; roles: readonly string[] }>)]
    .filter((entry) => entry.roles.includes(role))
    .map((entry) => entry.hook);
}

let mongo: MongoMemoryServer;
let dirs: { data: string; backup: string; upload: string };
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let maintenance: typeof import("@/lib/services/maintenance");
let service: typeof import("@/lib/services/panel-move.service");
let models: {
  User: typeof import("@/lib/db/models/user").UserModel;
  Server: typeof import("@/lib/db/models/server").ServerModel;
  Backup: typeof import("@/lib/db/models/backup").BackupModel;
  UserFile: typeof import("@/lib/db/models/user-file").UserFileModel;
  Module: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
  Node: typeof import("@/lib/db/models/node").NodeModel;
  Job: typeof import("@/lib/db/models/async-job").AsyncJobModel;
  Move: typeof import("@/lib/db/models/panel-move").PanelMoveModel;
  Log: typeof import("@/lib/db/models/project-log").ProjectLogModel;
  Identity: typeof import("@/lib/db/models/panel-identity").PanelIdentityModel;
};
let routes: {
  view: typeof import("@/app/api/admin/panel-move/route");
  prepare: typeof import("@/app/api/admin/panel-move/prepare/route");
  announce: typeof import("@/app/api/admin/panel-move/announce/route");
  end: typeof import("@/app/api/admin/panel-move/end/route");
};
let admin: string;
let plain: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  const root = await mkdtemp(path.join(os.tmpdir(), "aethera-move-"));
  dirs = { data: path.join(root, "run"), backup: path.join(root, "backup"), upload: path.join(root, "upload") };
  process.env.AETHERA_DATA_DIR = dirs.data;
  process.env.AETHERA_BACKUP_DIR = dirs.backup;
  process.env.AETHERA_WORLD_UPLOAD_DIR = dirs.upload;
  await (await import("@/lib/db/connection")).connectDB();
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  maintenance = await import("@/lib/services/maintenance");
  service = await import("@/lib/services/panel-move.service");
  models = {
    User: (await import("@/lib/db/models/user")).UserModel,
    Server: (await import("@/lib/db/models/server")).ServerModel,
    Backup: (await import("@/lib/db/models/backup")).BackupModel,
    UserFile: (await import("@/lib/db/models/user-file")).UserFileModel,
    Module: (await import("@/lib/db/models/installed-module")).InstalledModuleModel,
    Node: (await import("@/lib/db/models/node")).NodeModel,
    Job: (await import("@/lib/db/models/async-job")).AsyncJobModel,
    Move: (await import("@/lib/db/models/panel-move")).PanelMoveModel,
    Log: (await import("@/lib/db/models/project-log")).ProjectLogModel,
    Identity: (await import("@/lib/db/models/panel-identity")).PanelIdentityModel,
  };
  routes = {
    view: await import("@/app/api/admin/panel-move/route"),
    prepare: await import("@/app/api/admin/panel-move/prepare/route"),
    announce: await import("@/app/api/admin/panel-move/announce/route"),
    end: await import("@/app/api/admin/panel-move/end/route"),
  };
  admin = (
    await models.User.create({
      username: "root",
      email: "root@test.com",
      passwordHash: "x",
      roles: [],
      permissions: [{ name: "admin.system", allow: true }],
    })
  )._id.toString();
  plain = (
    await models.User.create({
      username: "plain",
      email: "plain@test.com",
      passwordHash: "x",
      roles: [],
      permissions: [{ name: "nodes.manage", allow: true }, { name: "module.manage", allow: true }],
    })
  )._id.toString();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(path.dirname(dirs.data), { recursive: true, force: true });
});

beforeEach(async () => {
  sent.length = 0;
  refusing.clear();
  online.clear();
  maintenance.forgetMaintenance();
  // Stage 6's server moves and runs of "empty this host".
  for (const c of ["servermoves", "hostemptyruns"]) await mongoose.connection.db!.collection(c).deleteMany({});
  for (const m of [models.Server, models.Backup, models.UserFile, models.Module, models.Node, models.Job, models.Move, models.Log]) {
    await (m as unknown as mongoose.Model<unknown>).deleteMany({});
  }
  await rm(dirs.data, { recursive: true, force: true });
  await rm(dirs.backup, { recursive: true, force: true });
  await rm(dirs.upload, { recursive: true, force: true });
  await mkdir(dirs.data, { recursive: true });
  await mkdir(dirs.backup, { recursive: true });
  await mkdir(dirs.upload, { recursive: true });
});

async function call(
  route: { GET?: unknown; POST?: unknown },
  method: "GET" | "POST",
  user: string | null,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.cookie = `access_token=${(await signAccessToken(user, [])).token}`;
  const req = new NextRequest("http://localhost:3000/api/admin/panel-move", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const handler = (route as Record<string, (r: NextRequest, c: unknown) => Promise<Response>>)[method];
  return handler(req, { params: Promise.resolve({}) });
}

const SAME = { address: { mode: "same" }, servers: "nodes", leftovers: [] };

async function seedNode(name: string, on = true): Promise<string> {
  const node = await models.Node.create({ name, state: "active", createdBy: admin, lastSeenAt: new Date() });
  const id = node._id.toString();
  if (on) online.add(id);
  return id;
}

async function seedServer(projectKey: string, identifier: string, host?: string) {
  return models.Server.create({
    name: identifier,
    projectKey,
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "latest",
    port: 25565,
    memory: 1024,
    ...(host ? { host } : {}),
  });
}

describe("who may", () => {
  it("refuses every route without a session, and without admin.system", async () => {
    for (const [route, method] of [
      [routes.view, "GET"],
      [routes.prepare, "POST"],
      [routes.announce, "POST"],
      [routes.end, "POST"],
    ] as const) {
      const body = method === "GET" ? undefined : {};
      expect((await call(route, method, null, body)).status).toBe(401);
      expect((await call(route, method, plain, body)).status).toBe(403);
    }
    expect(await models.Move.countDocuments()).toBe(0);
  });
});

describe("the checks and what travels", () => {
  it("lists jobs, servers of this machine, modules, uploads, backups and leftover folders", async () => {
    await models.Job.create({ type: "backup:create", status: "running", payload: {} });
    const local = await seedServer("alpha", "survival");
    const nodeId = await seedNode("berlin");
    await seedServer("alpha", "creative", nodeId);
    await models.Module.create({
      moduleId: "stats",
      name: "Stats",
      version: "1.4.0",
      type: "docker",
      status: "running",
      manifest: { id: "stats", version: "1.4.0", docker: { build: { repository: "https://git.example/stats" }, volumes: { data: "/data" } }, database: { name: "aethera_stats" } },
      config: [],
      sidebar: [],
      permissions: [],
      installedBy: admin,
    });
    await mkdir(path.join(dirs.data, "alpha-survival"));
    await mkdir(path.join(dirs.data, "beta-gone"));
    await writeFile(path.join(dirs.data, "beta-gone", "level.dat"), "x".repeat(64));
    await writeFile(path.join(dirs.backup, "a.tar.gz"), "b".repeat(10));
    await models.Backup.create({ serverId: local._id, name: "a", filename: "a.tar.gz", path: path.join(dirs.backup, "a.tar.gz"), size: 10, createdBy: admin });
    await models.Backup.create({ serverId: new mongoose.Types.ObjectId(), name: "gone", filename: "gone.tar.gz", path: path.join(dirs.backup, "gone.tar.gz"), size: 5, createdBy: admin });
    await models.Backup.create({ serverId: new mongoose.Types.ObjectId("000000000000000000000000"), name: "imp", filename: "imp.tar.gz", path: path.join(dirs.backup, "imp.tar.gz"), size: 7, strategy: "import", createdBy: admin });
    await models.Backup.create({ serverId: local._id, name: "remote", filename: "r.tar.gz", path: `${local._id}/r.tar.gz`, size: 3, host: nodeId, createdBy: admin });
    await models.UserFile.create({ identifier: "f1", originalFilename: "x.png", storagePath: path.join(dirs.upload, "upload-1"), mimeType: "image/png", sizeBytes: 12, userId: admin, expiresAt: new Date(Date.now() + 3600_000) });

    const res = await call(routes.view, "GET", admin);
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view.maintenance).toBeNull();
    expect(view.report).toBeNull();
    expect(view.prepare.checks).toEqual({
      jobsRunning: 1,
      localServers: [{ id: local._id.toString(), name: "survival", projectKey: "alpha" }],
      serverMovesPending: 0,
    });
    expect(view.prepare.modules).toEqual([
      { moduleId: "stats", name: "Stats", version: "1.4.0", status: "running", builtLocally: true, volumes: ["aethera-mod-stats-data"], database: "aethera_stats" },
    ]);
    expect(view.prepare.travels.uploads).toEqual({ count: 1, bytes: 12 });
    expect(view.prepare.travels.imports).toEqual({ count: 1, bytes: 7 });
    expect(view.prepare.travels.localBackups).toEqual([
      expect.objectContaining({ file: "a.tar.gz", serverName: "survival", bytes: 10 }),
      expect.objectContaining({ file: "gone.tar.gz", serverName: null, bytes: null }),
    ]);
    expect(view.prepare.leftovers).toEqual([{ name: "beta-gone", bytes: 64, travels: true }]);
    expect(view.prepare.nodes).toEqual([{ id: nodeId, name: "berlin", online: true }]);
    expect(view.prepare.exportCommand).toMatch(/aethera-migrate\.sh export$/);
    expect(view.prepare.restoreCommand).toMatch(/install\.sh --restore <bundle-file>$/);
    expect(view.prepare.pointCommand).toBeNull();
  });

  it("never offers the folders of a node's servers as leftovers (a runner on this machine shares the folder)", async () => {
    const nodeId = await seedNode("here");
    await seedServer("alpha", "creative", nodeId);
    await seedServer("beta", "lobby", nodeId);
    await mkdir(path.join(dirs.data, "alpha-creative"));
    await mkdir(path.join(dirs.data, "lobby"));
    await mkdir(path.join(dirs.data, "beta-gone"));

    const view = await (await call(routes.view, "GET", admin)).json();
    expect(view.prepare.leftovers.map((l: { name: string }) => l.name)).toEqual(["beta-gone"]);
    expect((await call(routes.prepare, "POST", admin, { ...SAME, leftovers: [{ name: "alpha-creative", travels: true }] })).status).toBe(400);
  });
});

describe("preparing a move", () => {
  it("is refused while a job runs, while servers are here and the way is nodes, and for a bad address", async () => {
    await models.Job.create({ type: "backup:create", status: "pending", payload: {} });
    expect((await call(routes.prepare, "POST", admin, SAME)).status).toBe(409);
    await models.Job.deleteMany({});

    await seedServer("alpha", "survival");
    expect((await call(routes.prepare, "POST", admin, SAME)).status).toBe(409);
    expect((await call(routes.prepare, "POST", admin, { ...SAME, servers: "include-local", address: { mode: "new", url: "http://plain.example" } })).status).toBe(400);
    expect((await call(routes.prepare, "POST", admin, { ...SAME, servers: "include-local", address: { mode: "new", url: "https://x.example/sub" } })).status).toBe(400);
    expect((await call(routes.prepare, "POST", admin, { ...SAME, servers: "everything" })).status).toBe(400);
    expect((await call(routes.prepare, "POST", admin, { ...SAME, servers: "include-local", leftovers: [{ name: "../etc", travels: true }] })).status).toBe(400);
    expect(maintenance.maintenanceNow()).toBeNull();
    expect(await models.Move.countDocuments()).toBe(0);
  });

  it("is refused while a server move waits for its confirmation, while servers move between hosts, and while a host is emptied", async () => {
    const db = mongoose.connection.db!;
    // Moved: its copy on the old host waits for the user's confirmation.
    await db.collection("servermoves").insertOne({ state: "moved", pending: [], waitingFor: null, error: null });
    const view = await (await call(routes.view, "GET", admin)).json();
    expect(view.prepare.checks.serverMovesPending).toBe(1);
    const waiting = await call(routes.prepare, "POST", admin, SAME);
    expect(waiting.status).toBe(409);
    expect((await waiting.json()).error).toMatch(/confirmation/);
    await db.collection("servermoves").deleteMany({});

    await db.collection("servermoves").insertOne({ state: "moving", pending: [], waitingFor: null, error: null });
    const moving = await call(routes.prepare, "POST", admin, SAME);
    expect(moving.status).toBe(409);
    expect((await moving.json()).error).toMatch(/moving between hosts/);
    await db.collection("servermoves").deleteMany({});

    await db.collection("hostemptyruns").insertOne({ state: "running", from: "x", items: [] });
    const emptying = await call(routes.prepare, "POST", admin, SAME);
    expect(emptying.status).toBe(409);
    expect((await emptying.json()).error).toMatch(/moving between hosts/);
    await db.collection("hostemptyruns").deleteMany({});

    expect(maintenance.maintenanceNow()).toBeNull();
    expect((await call(routes.prepare, "POST", admin, SAME)).status).toBe(200);
  });

  it("puts the panel into maintenance, keeps the choices, and writes the audit entry", async () => {
    await mkdir(path.join(dirs.data, "old-one"));
    await mkdir(path.join(dirs.data, "old-two"));
    const res = await call(routes.prepare, "POST", admin, { ...SAME, leftovers: [{ name: "old-two", travels: false }] });
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view.maintenance).toMatchObject({ reason: "move" });
    expect(maintenance.maintenanceNow()).toMatchObject({ reason: "move" });
    expect(view.prepare.prepared).toMatchObject({
      byName: "root",
      address: { mode: "same" },
      servers: "nodes",
      leftovers: [
        { name: "old-one", travels: true },
        { name: "old-two", travels: false },
      ],
      announced: { taken: [], notReached: [] },
      exportedAt: null,
    });
    expect(view.prepare.leftovers.map((l: { travels: boolean }) => l.travels)).toEqual([true, false]);
    const log = await models.Log.findOne({ action: "PANEL_MOVE_PREPARED" }).lean();
    expect(log).toMatchObject({ projectKey: "_nodes", details: { address: "same", servers: "nodes", leftoversTravelling: 1, leftoversStaying: 1 } });
    expect(sent).toEqual([]);

    // Once is enough.
    expect((await call(routes.prepare, "POST", admin, SAME)).status).toBe(409);
  });

  it("announces a new address to every node, signed with the panel's key, and lists those not reached", async () => {
    const berlin = await seedNode("berlin");
    const paris = await seedNode("paris");
    refusing.add(paris);
    await seedNode("rome", false);
    const res = await call(routes.prepare, "POST", admin, { ...SAME, address: { mode: "new", url: "https://new.example/" } });
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view.prepare.prepared.address).toEqual({ mode: "new", url: "https://new.example" });
    expect(view.prepare.prepared.announced).toEqual({ taken: ["berlin"], notReached: ["paris", "rome"] });
    expect(view.prepare.pointCommand).toBe(
      "docker exec aethera-runner node /opt/aethera-runner/runner.cjs point https://new.example",
    );
    expect(sent.map((s) => [s.nodeId, s.type])).toEqual(
      expect.arrayContaining([
        [berlin, "node.announce"],
        [paris, "node.announce"],
      ]),
    );
    const identity = await models.Identity.findOne().lean<{ publicKey: string; generation: number }>();
    const opened = openAnnouncement(sent[0].args.announcement, identity!.publicKey);
    expect(opened).toMatchObject({ url: "https://new.example", generation: identity!.generation });

    // Again: only to those that did not take it.
    refusing.clear();
    sent.length = 0;
    const again = await (await call(routes.announce, "POST", admin, {})).json();
    expect(sent.map((s) => s.nodeId)).toEqual([paris]);
    expect(again.prepare.prepared.announced).toEqual({ taken: ["berlin", "paris"], notReached: ["rome"] });
  });

  it("announces to a node that connects later", async () => {
    service.startPanelMoveAnnouncer();
    const rome = await seedNode("rome", false);
    await call(routes.prepare, "POST", admin, { ...SAME, address: { mode: "new", url: "https://new.example" } });
    expect(sent).toEqual([]);
    online.add(rome);
    for (const hook of hooks) await hook(rome);
    expect(sent.map((s) => s.nodeId)).toEqual([rome]);
    const doc = await models.Move.findOne().lean();
    expect(doc?.prepared?.announcedTo).toEqual([rome]);
    // Not twice.
    for (const hook of hooks) await hook(rome);
    expect(sent).toHaveLength(1);
  });

  it("announces to a CloudNet node and a servers node that connect later, each by the hooks of its role", async () => {
    service.startPanelMoveAnnouncer();
    const lobby = (
      await models.Node.create({
        name: "lobby",
        state: "active",
        role: "cloudnet",
        network: new mongoose.Types.ObjectId(),
        createdBy: admin,
        lastSeenAt: new Date(),
      })
    )._id.toString();
    const rome = await seedNode("rome", false);
    await call(routes.prepare, "POST", admin, { ...SAME, address: { mode: "new", url: "https://new.example" } });
    expect(sent).toEqual([]);
    for (const [id, role] of [
      [lobby, "cloudnet"],
      [rome, "servers"],
    ] as const) {
      online.add(id);
      for (const hook of hooksFor(role)) await hook(id);
    }
    expect(sent.map((s) => [s.nodeId, s.type]).sort()).toEqual(
      [
        [lobby, "node.announce"],
        [rome, "node.announce"],
      ].sort(),
    );
    const doc = await models.Move.findOne().lean();
    expect([...(doc?.prepared?.announcedTo ?? [])].sort()).toEqual([lobby, rome].sort());
  });
});

describe("cancelling a prepared move", () => {
  it("ends maintenance, forgets the move, and says so in the audit log", async () => {
    await call(routes.prepare, "POST", admin, SAME);
    const res = await call(routes.end, "POST", admin, {});
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view.maintenance).toBeNull();
    expect(view.prepare.prepared).toBeNull();
    expect(maintenance.maintenanceNow()).toBeNull();
    expect(await models.Log.findOne({ action: "PANEL_MAINTENANCE_ENDED" }).lean()).toMatchObject({ details: { reason: "cancelled" } });
    expect((await call(routes.end, "POST", admin, {})).status).toBe(409);
  });

  it("is refused once the export wrote a bundle, and points to resume", async () => {
    await call(routes.prepare, "POST", admin, SAME);
    await models.Move.updateOne({ key: "panel" }, { $set: { exported: { bundleId: "b1", at: new Date() } } });

    const res = await call(routes.end, "POST", admin, {});
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/bundle/);
    expect(body.error).toContain("sudo bash aethera-migrate.sh resume");
    expect(maintenance.maintenanceNow()).toMatchObject({ reason: "move" });
    const doc = await models.Move.findOne({ key: "panel" }).lean();
    expect(doc?.prepared).toBeTruthy();
    expect(doc?.exported).toMatchObject({ bundleId: "b1" });
    expect(await models.Log.countDocuments({ action: "PANEL_MAINTENANCE_ENDED" })).toBe(0);

    // After resume (which raised the generation), maintenance ends as before.
    await maintenance.setMaintenance({ reason: "resumed", by: null });
    const ended = await call(routes.end, "POST", admin, {});
    expect(ended.status).toBe(200);
    expect((await ended.json()).prepare.prepared).toBeNull();
    expect(maintenance.maintenanceNow()).toBeNull();
  });
});

describe("the report after a restore", () => {
  async function restored(counts: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    await models.Move.create({
      key: "panel",
      maintenance: { since: new Date(), reason: "restored", by: null },
      restore: {
        at: new Date(),
        bundleId: "b1",
        bundleCreatedAt: new Date(Date.now() - 60_000),
        panelVersion: "1.2.0",
        fromGeneration: 1,
        generation: 2,
        includeLocalServers: false,
        localHostOff: false,
        counts,
        pieces: [
          { piece: "install", files: 3, bytes: 100, missing: 0 },
          { piece: "backup", files: 1, bytes: 10, missing: 0 },
        ],
        images: ["stats"],
        repairs: { startedAt: new Date(), at: new Date(), containerIdsCleared: 0, modules: [{ moduleId: "stats", result: "image" }] },
        ...extra,
      },
    });
    await maintenance.loadMaintenance();
  }

  const zero = { users: 2, roles: 0, projects: 0, servers: 0, blueprints: 0, backups: 0, userFiles: 0, nodes: 0, modules: 0 };

  it("shows no difference when everything is as the bundle said, and only an admin ends it", async () => {
    await restored({ ...zero, userFiles: 1, userFileExpiries: [Date.now() + 3600_000, Date.now() - 1000] });
    await writeFile(path.join(dirs.upload, "upload-2"), "u");
    await models.UserFile.create({ identifier: "f2", originalFilename: "y.png", storagePath: path.join(dirs.upload, "upload-2"), mimeType: "image/png", sizeBytes: 1, userId: admin, expiresAt: new Date(Date.now() + 3600_000) });
    const view = await (await call(routes.view, "GET", admin)).json();
    expect(view.maintenance).toMatchObject({ reason: "restored" });
    expect(view.report).toMatchObject({ panelVersion: "1.2.0", fromGeneration: 1, generation: 2, ended: null });
    expect(view.report.differences).toEqual([]);

    expect((await call(routes.end, "POST", plain, {})).status).toBe(403);
    const ended = await (await call(routes.end, "POST", admin, {})).json();
    expect(ended.maintenance).toBeNull();
    expect(ended.report.ended).toMatchObject({ byName: "root" });
    expect(maintenance.maintenanceNow()).toBeNull();
    expect(await models.Log.findOne({ action: "PANEL_MAINTENANCE_ENDED" }).lean()).toMatchObject({ details: { reason: "restored" } });
  });

  it("lists every difference: counts, missing pieces and files, runners away, modules not as before", async () => {
    await restored(
      { ...zero, servers: 3, modules: 1, nodes: 1 },
      {
        pieces: [{ piece: "volume:aethera-mod-stats-data", files: 4, bytes: 50, missing: 1 }],
        repairs: { startedAt: new Date(), at: new Date(), containerIdsCleared: 1, modules: [{ moduleId: "stats", result: "rebuilt" }] },
      },
    );
    const nodeId = await seedNode("berlin", false);
    await models.Module.create({ moduleId: "stats", name: "Stats", version: "1.4.0", type: "docker", status: "running", manifest: { id: "stats" }, config: [], sidebar: [], permissions: [], installedBy: admin });
    const local = await seedServer("alpha", "survival");
    await models.Backup.create({ serverId: local._id, name: "a", filename: "a.tar.gz", path: path.join(dirs.backup, "a.tar.gz"), size: 10, createdBy: admin });
    const view = await (await call(routes.view, "GET", admin)).json();
    const kinds = view.report.differences.map((d: { kind: string }) => d.kind);
    expect(view.report.differences).toEqual(
      expect.arrayContaining([
        { kind: "count", what: "servers", bundle: 3, now: 1 },
        { kind: "count", what: "backups", bundle: 0, now: 1 },
        { kind: "piece", piece: "volume:aethera-mod-stats-data", missing: 1 },
        expect.objectContaining({ kind: "backupFile", file: "a.tar.gz" }),
        { kind: "runner", id: nodeId, name: "berlin" },
        { kind: "module", moduleId: "stats", name: "Stats", repair: "rebuilt", healthy: true },
      ]),
    );
    expect(kinds).not.toContain("userFile");
  });

  it("does not count a module without a container, and lists one pulled again", async () => {
    await restored(
      { ...zero, modules: 3 },
      {
        repairs: {
          startedAt: new Date(),
          at: new Date(),
          containerIdsCleared: 0,
          modules: [
            { moduleId: "discord", result: "image" },
            { moduleId: "stats", result: "pulled" },
          ],
        },
      },
    );
    const mod = (moduleId: string, type: "docker" | "code") =>
      models.Module.create({ moduleId, name: moduleId, version: "1.0.0", type, status: "running", manifest: { id: moduleId }, config: [], sidebar: [], permissions: [], installedBy: admin });
    await mod("pages", "code");
    await mod("discord", "docker");
    await mod("stats", "docker");

    const view = await (await call(routes.view, "GET", admin)).json();
    expect(view.report.modules).toEqual([
      expect.objectContaining({ moduleId: "discord", repair: "image" }),
      expect.objectContaining({ moduleId: "pages", repair: "none" }),
      expect.objectContaining({ moduleId: "stats", repair: "pulled" }),
    ]);
    expect(view.report.differences).toEqual([
      { kind: "module", moduleId: "stats", name: "stats", repair: "pulled", healthy: true },
    ]);
  });

  it("does not take a module stopped on purpose as a difference", async () => {
    await restored(
      { ...zero, modules: 1 },
      { repairs: { startedAt: new Date(), at: new Date(), containerIdsCleared: 0, modules: [{ moduleId: "stats", result: "image" }] } },
    );
    await models.Module.create({ moduleId: "stats", name: "Stats", version: "1.0.0", type: "docker", status: "stopped", manifest: { id: "stats" }, config: [], sidebar: [], permissions: [], installedBy: admin, internalUrl: "http://aethera-mod-stats.invalid:3000" });

    const view = await (await call(routes.view, "GET", admin)).json();
    expect(view.report.modules).toEqual([expect.objectContaining({ moduleId: "stats", repair: "image", stopped: true })]);
    expect(view.report.differences).toEqual([]);
  });
});

describe("the old move that came along in the bundle", () => {
  /** A restored panel whose database still holds the old panel's prepared move and export. */
  async function restoredWithOldMove() {
    const identity = await (await import("@/lib/nodes/identity")).getPanelIdentity();
    const at = new Date(Date.now() - 3600_000);
    await models.Move.create({
      key: "panel",
      maintenance: { since: new Date(), reason: "restored", by: null },
      prepared: {
        at,
        by: new mongoose.Types.ObjectId(admin),
        address: { mode: "new", url: "https://old-move.example", issuedAt: at.getTime() },
        announcement: { announcement: "e30", sig: "old" },
        servers: "nodes",
        leftovers: [],
        announcedTo: [],
        panelVersion: "1.2.0",
      },
      exported: { bundleId: "b1", at: new Date(Date.now() - 1800_000) },
      restore: {
        at: new Date(),
        bundleId: "b1",
        bundleCreatedAt: new Date(Date.now() - 1800_000),
        panelVersion: "1.2.0",
        fromGeneration: identity.generation,
        generation: identity.generation + 1,
        includeLocalServers: false,
        localHostOff: false,
        counts: {},
        pieces: [],
        images: [],
        repairs: { startedAt: new Date(), at: new Date(), containerIdsCleared: 0, modules: [] },
      },
    });
    await maintenance.loadMaintenance();
  }

  it("is never announced, neither again nor to a node that connects", async () => {
    await restoredWithOldMove();
    const berlin = await seedNode("berlin");

    const again = await call(routes.announce, "POST", admin, {});
    expect(again.status).toBe(409);
    service.startPanelMoveAnnouncer();
    for (const hook of hooks) await hook(berlin);
    expect(sent).toEqual([]);
    expect((await models.Move.findOne().lean())?.prepared?.announcedTo).toEqual([]);
  });

  it("is forgotten when maintenance ends after the restore", async () => {
    await restoredWithOldMove();
    const res = await call(routes.end, "POST", admin, {});
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view.maintenance).toBeNull();
    expect(view.prepare.prepared).toBeNull();
    expect(view.report.ended).toMatchObject({ byName: "root" });
    const doc = await models.Move.findOne({ key: "panel" }).lean();
    expect(doc?.prepared).toBeNull();
    expect(doc?.exported).toBeNull();
    expect(doc?.restore?.endedAt).toBeTruthy();
  });

  it("does not hold back a move prepared on this panel after the restore", async () => {
    await restoredWithOldMove();
    await call(routes.end, "POST", admin, {});
    const berlin = await seedNode("berlin");
    const res = await call(routes.prepare, "POST", admin, { ...SAME, address: { mode: "new", url: "https://next.example" } });
    expect(res.status).toBe(200);
    expect(sent.map((s) => [s.nodeId, s.type])).toEqual([[berlin, "node.announce"]]);
    expect((await res.json()).prepare.prepared.announced).toEqual({ taken: ["berlin"], notReached: [] });
  });
});

describe("the migrate script's moves in flight (#140)", () => {
  it("is the filter of MOVES_IN_FLIGHT, backups being moved back included", async () => {
    const { readFileSync } = await import("node:fs");
    const { MOVES_IN_FLIGHT } = await import("@/lib/db/models/server-move");
    const script = readFileSync("aethera-migrate.sh", "utf8");
    const line = script.split("\n").find((l) => l.includes("db.servermoves.countDocuments({ $or: [{ state:"));
    expect(line, "the script counts moves in flight").toBeTruthy();
    const filter = /db\.servermoves\.countDocuments\((\{ \$or: .*\})\) \+$/.exec(line!.trimEnd())?.[1];
    expect(filter).toBeTruthy();
    expect(new Function(`return (${filter})`)()).toEqual(MOVES_IN_FLIGHT);
  });
});
