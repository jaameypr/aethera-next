import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { NextRequest } from "next/server";
import { HostError } from "@/host/errors";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";
import { HttpError } from "@/lib/api/errors";
import { FakeDisk } from "./fake-disk";
import { activeCloudnetNode, callRoute, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { lobby, survival } from "./service-fixture";

// The files of a static service, as a browser asks for them: only of a
// service of this network that keeps files, only paths inside its folder,
// and every change in the network's log with its path.

const fake = vi.hoisted(() => ({ now: null as unknown as FakeDisk, away: false, seen: null as unknown }));
vi.mock("@/lib/nodes/cloudnet.service", () => ({
  cloudnetDiskOrder: (...a: Parameters<FakeDisk["order"]>) => fake.now.order(...a),
  assertCloudnetReachable: async () => {
    if (fake.away) throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
  },
}));
vi.mock("@/lib/nodes/transfer", () => ({
  sendForOrder: (...a: Parameters<FakeDisk["send"]>) => fake.now.send(...a),
  receiveForOrder: (...a: Parameters<FakeDisk["receive"]>) => fake.now.receive(...a),
  assertTransferRoom: () => {},
}));
vi.mock("@/lib/networks/network-state", () => ({ serviceOf: async () => fake.seen }));

setUpNetworkDb();
const { rememberStaticServices } = await import("@/lib/networks/service-records");
const { ProjectLogModel } = await import("@/lib/db/models/project-log");
const { AsyncJobModel } = await import("@/lib/db/models/async-job");
const { NetworkModel } = await import("@/lib/db/models/network");

const S = "Survival-1";
let root: string;
let net: NetworkFixture;
let node: string;
let routes: Record<"files" | "download" | "upload" | "finish", Record<string, unknown>>;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-service-files-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backups");
  routes = {
    files: await import("@/app/api/networks/[key]/services/[name]/files/route"),
    download: await import("@/app/api/networks/[key]/services/[name]/files/download/route"),
    upload: await import("@/app/api/networks/[key]/services/[name]/uploads/[uploadId]/route"),
    finish: await import("@/app/api/networks/[key]/services/[name]/uploads/[uploadId]/finish/route"),
  };
});
afterAll(() => rm(root, { recursive: true, force: true }));

beforeEach(async () => {
  fake.now = new FakeDisk();
  fake.away = false;
  fake.seen = null;
  fake.now.add(S, { "server.properties": "motd=hi", "world/level.dat": "x", "plugins/a.jar": "jar", "link-out": "", empty: null });
  net = await networkFixture();
  node = await activeCloudnetNode(net.id, "cn-1");
  await rememberStaticServices(net.id, [survival(node)]);
});

type Over = { user?: string | null; params?: Record<string, string>; query?: Record<string, string>; body?: unknown };
function call(route: keyof typeof routes, method: string, o: Over = {}): Promise<Response> {
  return callRoute(routes[route][method], {
    method,
    user: o.user === undefined ? net.users.manager : o.user,
    params: { key: net.key, name: S, ...o.params },
    url: `/api/networks/x/services/x/files?${new URLSearchParams(o.query)}`,
    body: o.body,
  });
}
const log = async () =>
  (await ProjectLogModel.find({ projectKey: `_network:${net.id}`, action: /^NETWORK_F/ }).sort({ _id: 1 }).lean()).map(
    (e) => [e.action, e.details as Record<string, unknown>, String(e.actor)] as const,
  );
const code = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code];

const EVERY: [keyof typeof routes, string, Over][] = [
  ["files", "GET", {}],
  ["files", "PUT", { body: { path: "a", content: "x" } }],
  ["files", "POST", { body: { folder: "a" } }],
  ["files", "DELETE", { query: { path: "a" } }],
  ["download", "GET", { query: { path: "" } }],
  ["upload", "GET", { params: { uploadId: randomUUID() } }],
  ["upload", "DELETE", { params: { uploadId: randomUUID() } }],
  ["finish", "POST", { params: { uploadId: randomUUID() }, body: { path: "a" } }],
];

describe("who may", () => {
  it.each(EVERY)("%s %s: no viewer, no stranger, no global admin", async (route, method, over) => {
    expect((await call(route, method, { ...over, user: net.users.viewer })).status).toBe(403);
    expect((await call(route, method, { ...over, user: net.users.outsider })).status).toBe(404);
    expect((await call(route, method, { ...over, user: net.users.superadmin })).status).toBe(404);
    expect((await call(route, method, { ...over, user: null })).status).toBe(401);
    expect(fake.now.asked).toEqual([]);
  });
});

describe("the service a request names", () => {
  it.each(EVERY)("%s %s: is a static one of this network", async (route, method, over) => {
    const other = await networkFixture();
    const theirs = await activeCloudnetNode(other.id, "cn-2");
    await rememberStaticServices(other.id, [survival(theirs, { name: "Theirs-1" })]);
    fake.now.add("Theirs-1", { a: "x" });
    for (const name of ["Theirs-1", "..", "a/b", "Survival"]) {
      expect(await code(await call(route, method, { ...over, params: { ...over.params, name } }))).toEqual([404, "SERVICE_GONE"]);
    }
    // A rotating one that runs now: it keeps no files.
    fake.seen = { service: lobby(node), nodeId: node };
    expect(await code(await call(route, method, { ...over, params: { ...over.params, name: "Lobby-1" } }))).toEqual([404, "SERVICE_GONE"]);
    expect(fake.now.asked).toEqual([]);
  });

  it("is asked of its own node, and of the network's only one where that is not known", async () => {
    await call("files", "GET");
    expect(fake.now.nodes).toEqual([node]);
    await rememberStaticServices(net.id, [survival(null, { name: "Old-1" })]);
    fake.now.add("Old-1", { a: "x" });
    expect((await call("files", "GET", { params: { name: "Old-1" } })).status).toBe(200);
    expect(fake.now.nodes).toEqual([node, node]);
  });

  it("is not guessed at when the network has no node", async () => {
    const empty = await networkFixture();
    await rememberStaticServices(empty.id, [survival(null)]);
    const res = await call("files", "GET", { user: empty.users.manager, params: { key: empty.key } });
    expect(await code(res)).toEqual([409, "SERVICE_NODE_UNKNOWN"]);
  });
});

describe("a path", () => {
  const BAD = ["..", "../other", "a/../../b", "/etc/passwd", "a//b", "a/.", "a\u0000b", "a\nb", ".wrapper", ".wrapper/wrapper.json", "x/".repeat(70) + "x"];
  it.each(BAD)("that leaves the folder, or is CloudNet's own, is refused before the node is asked: %j", async (bad) => {
    const tries = [
      await call("files", "GET", { query: { path: bad } }),
      await call("files", "GET", { query: { folder: bad } }),
      await call("files", "PUT", { body: { path: bad, content: "x" } }),
      await call("files", "POST", { body: { folder: bad } }),
      await call("files", "POST", { body: { from: bad, to: "ok" } }),
      await call("files", "POST", { body: { from: "ok", to: bad } }),
      await call("files", "DELETE", { query: { path: bad } }),
      await call("download", "GET", { query: { path: bad } }),
      await call("finish", "POST", { params: { uploadId: randomUUID() }, body: { path: bad } }),
    ];
    for (const res of tries) expect(await code(res)).toEqual([400, "PATH_INVALID"]);
    expect(fake.now.asked).toEqual([]);
    expect(await log()).toEqual([]);
  });

  it.each([null, 5, ["a"], { $ne: "" }])("that is no text is refused: %j", async (bad) => {
    expect(await code(await call("files", "PUT", { body: { path: bad, content: "x" } }))).toEqual([400, "PATH_INVALID"]);
  });

  it("of the folder itself is none to write, move or delete", async () => {
    expect((await call("files", "DELETE", { query: { path: "" } })).status).toBe(400);
    expect((await call("files", "DELETE")).status).toBe(400);
    expect((await call("files", "POST", { body: { from: "", to: "a" } })).status).toBe(400);
    expect((await call("files", "POST", { body: { from: "world", to: "world/in" } })).status).toBe(400);
    expect(fake.now.asked).toEqual([]);
  });
});

describe("the files", () => {
  it("are listed one folder at a time, the folders first, a link as what it is", async () => {
    const top = await (await call("files", "GET")).json();
    expect(top.truncated).toBe(false);
    expect(top.entries.map((e: { name: string }) => e.name)).toEqual(["empty", "plugins", "world", "link-out", "server.properties"]);
    expect(top.entries.find((e: { name: string }) => e.name === "link-out")).toMatchObject({ isDirectory: false, special: true });
    expect(await (await call("files", "GET", { query: { folder: "world" } })).json()).toMatchObject({
      entries: [{ name: "level.dat", path: "world/level.dat", isDirectory: false, size: 1, modifiedAt: expect.stringMatching(/^2025-/) }],
    });
  });

  it("are read with a version and saved against it, in the log with the path and no text of it", async () => {
    const { content, version } = await (await call("files", "GET", { query: { path: "server.properties" } })).json();
    expect(content).toBe("motd=hi");
    const saved = await call("files", "PUT", { body: { path: "server.properties", content: "motd=secret", seen: version } });
    expect(await saved.json()).toEqual({ version: "b".repeat(64) });
    expect(fake.now.text(S, "server.properties")).toBe("motd=secret");
    const [[action, details, actor], ...more] = await log();
    expect(more).toEqual([]);
    expect([action, actor]).toEqual(["NETWORK_FILE_WRITTEN", net.users.manager]);
    expect(details).toEqual({
      networkId: net.id,
      networkKey: net.key,
      networkName: "Lobby net",
      nodeId: node,
      nodeName: "cn-1",
      service: S,
      path: "server.properties",
      size: 11,
    });
  });

  it("are not saved over another one's change, and that leaves no entry", async () => {
    const res = await call("files", "PUT", { body: { path: "server.properties", content: "x", seen: "c".repeat(64) } });
    expect(await code(res)).toEqual([409, "FILE_CHANGED"]);
    const there = await call("files", "PUT", { body: { path: "server.properties", content: "x", seen: "none" } });
    expect(await code(there)).toEqual([409, "FILE_CHANGED"]);
    expect(await log()).toEqual([]);
  });

  it.each([
    { path: "a", content: 5 },
    { path: "a", content: "x", seen: 5 },
    { path: "a", content: "x", seen: "v1" },
    "no json",
    [],
  ])("a save without a text, or with no version, is refused: %j", async (body) => {
    expect((await call("files", "PUT", { body })).status).toBe(400);
    expect(fake.now.asked).toEqual([]);
  });

  it("a text larger than the editor takes is refused", async () => {
    const res = await call("files", "PUT", { body: { path: "a", content: "x".repeat(TEXT_FILE_MAX_BYTES + 1) } });
    expect(await code(res)).toEqual([413, "TOO_LARGE"]);
    expect(fake.now.asked).toEqual([]);
  });

  it("make a folder, move and delete: each in the log with its path", async () => {
    expect((await call("files", "POST", { body: { folder: "plugins/new" } })).status).toBe(201);
    expect((await call("files", "POST", { body: { from: "plugins/a.jar", to: "plugins/b.jar" } })).status).toBe(200);
    expect((await call("files", "DELETE", { query: { path: "plugins/b.jar" } })).status).toBe(204);
    expect((await log()).map(([action, d]) => [action, d.path, d.to])).toEqual([
      ["NETWORK_FOLDER_CREATED", "plugins/new", undefined],
      ["NETWORK_FILE_MOVED", "plugins/a.jar", "plugins/b.jar"],
      ["NETWORK_FILE_DELETED", "plugins/b.jar", undefined],
    ]);
  });

  it("a change the node refused leaves no entry; one nobody knows the end of stays, marked", async () => {
    fake.now.fail = { on: "files.remove", error: new HostError("LINK_REFUSED", "This is a link") };
    expect(await code(await call("files", "DELETE", { query: { path: "link-out/x" } }))).toEqual([409, "LINK_REFUSED"]);
    expect(await log()).toEqual([]);

    fake.now.fail = { on: "files.remove", error: new HostError("HOST_UNREACHABLE", "The node cannot be reached right now") };
    expect(await code(await call("files", "DELETE", { query: { path: "world" } }))).toEqual([503, "HOST_UNREACHABLE"]);
    expect(await log()).toEqual([["NETWORK_FILE_DELETED", expect.objectContaining({ path: "world", result: "unknown" }), net.users.manager]]);
  });

  it("a folder that could not be deleted whole is said to be gone in part, and its entry stays", async () => {
    fake.now.fail = { on: "files.remove", error: new HostError("NOT_ALL_REMOVED", "The folder could not be removed whole") };
    expect(await code(await call("files", "DELETE", { query: { path: "world" } }))).toEqual([409, "NOT_ALL_REMOVED"]);
    expect(await log()).toEqual([["NETWORK_FILE_DELETED", expect.objectContaining({ path: "world", result: "partly" }), net.users.manager]]);
  });

  it("a node that is away is told before anything is written down", async () => {
    fake.away = true;
    for (const [route, method, over] of EVERY.slice(1, 4)) {
      expect(await code(await call(route, method, over))).toEqual([503, "HOST_UNREACHABLE"]);
    }
    expect(await log()).toEqual([]);
    expect(fake.now.asked).toEqual([]);
  });

  it("a runner from before them is told as too old", async () => {
    fake.now.fail = { on: "files.list", error: new HttpError(409, "This node's runner does not know files yet", "RUNNER_TOO_OLD") };
    expect(await code(await call("files", "GET"))).toEqual([409, "RUNNER_TOO_OLD"]);
  });
});

describe("a download", () => {
  it("is a file, whatever is in it, and never a page", async () => {
    fake.now.add(S, { "x/<b>'.html": "<script>alert(1)</script>" });
    const res = await call("download", "GET", { query: { path: "x/<b>'.html" } });
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-disposition": "attachment; filename*=UTF-8''%3Cb%3E%27.html",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-length": "25",
    });
    expect(await res.text()).toBe("<script>alert(1)</script>");
  });

  it("of a folder, or of all of it, is an archive of a size nobody knows yet", async () => {
    const one = await call("download", "GET", { query: { path: "world" } });
    expect(one.headers.get("content-disposition")).toContain("world.tar.gz");
    expect(one.headers.get("content-length")).toBeNull();
    const all = await call("download", "GET", { query: { path: "" } });
    expect(all.headers.get("content-disposition")).toContain("Survival-1.tar.gz");
  });

  it("says first whether it can start", async () => {
    expect(await (await call("download", "GET", { query: { path: "world", check: "1" } })).json()).toEqual({ ok: true });
    fake.away = true;
    expect((await call("download", "GET", { query: { path: "world", check: "1" } })).status).toBe(503);
    expect(fake.now.asked).toEqual([]);
  });
});

describe("an uploaded file", () => {
  async function put(uploadId: string, bytes: Buffer, o: Over & { purpose?: string; size?: number } = {}) {
    const req = new NextRequest("http://localhost:3000/api/networks/x", {
      method: "PUT",
      headers: {
        cookie: await cookieFor(o.user ?? net.users.manager),
        "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength),
        "x-upload-offset": "0",
        "x-upload-size": String(o.size ?? bytes.byteLength),
        "x-upload-purpose": o.purpose ?? "service-file",
      },
      body: new Uint8Array(bytes),
    });
    const params = { key: net.key, name: S, uploadId, ...o.params };
    return (routes.upload.PUT as (r: NextRequest, c: unknown) => Promise<Response>)(req, { params: Promise.resolve(params) });
  }
  async function ended(res: Response) {
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: string };
    await vi.waitFor(async () => expect((await AsyncJobModel.findById(jobId).lean())?.status).not.toBe("running"));
    return (await AsyncJobModel.findById(jobId).lean())!;
  }
  const staged = async () => (await readdir(path.join(root, "run", ".uploads-in-pieces")).catch(() => [])).length;

  it("is put in place once it is whole, in the log, and nothing of it stays here", async () => {
    const id = randomUUID();
    expect(await (await put(id, Buffer.from("jar"))).json()).toEqual({ size: 3 });
    const job = await ended(await call("finish", "POST", { params: { uploadId: id }, body: { path: "plugins/new.jar" } }));
    expect(job).toMatchObject({ status: "done", progress: 100, result: { path: "plugins/new.jar" } });
    expect(fake.now.text(S, "plugins/new.jar")).toBe("jar");
    expect((await log()).map(([action, d]) => [action, d.path, d.size])).toEqual([["NETWORK_FILE_WRITTEN", "plugins/new.jar", 3]]);
    expect(await staged()).toBe(0);
  });

  it("is found by its own user and for its own service only", async () => {
    const id = randomUUID();
    await put(id, Buffer.from("jar"));
    await rememberStaticServices(net.id, [survival(node, { name: "Other-1" })]);
    for (const over of [{ user: net.users.admin }, { params: { name: "Other-1" } }]) {
      const at = { ...over, params: { uploadId: id, ...("params" in over ? over.params : {}) } };
      expect((await call("upload", "GET", at)).status).toBe(404);
      expect((await call("finish", "POST", { ...at, body: { path: "a" } })).status).toBe(404);
      expect((await call("upload", "DELETE", at)).status).toBe(404);
    }
    expect((await call("upload", "DELETE", { params: { uploadId: id } })).status).toBe(204);
    expect(await staged()).toBe(0);
  });

  it("of another purpose, or not whole, is refused", async () => {
    expect((await put(randomUUID(), Buffer.from("x"), { purpose: "template-file" })).status).toBe(400);
    const id = randomUUID();
    await put(id, Buffer.from("x"), { size: 9 });
    expect((await call("finish", "POST", { params: { uploadId: id }, body: { path: "a" } })).status).toBe(409);
    expect((await call("upload", "DELETE", { params: { uploadId: id } })).status).toBe(204);
  });

  it("is not put in place for someone who lost the right meanwhile", async () => {
    const id = randomUUID();
    await put(id, Buffer.from("jar"));
    // The route asked for the right; it is gone when the job begins.
    const { finishServiceUpload } = await import("@/lib/networks/service-uploads.service");
    const { servicePlace } = await import("@/lib/networks/service-disk");
    const { resolveNetworkAccess } = await import("@/lib/networks/network-access");
    const place = await servicePlace((await resolveNetworkAccess(net.key, net.users.manager))!, S);
    await NetworkModel.updateOne({ _id: net.id }, { $pull: { members: { userId: net.users.manager } } });
    const { jobId } = await finishServiceUpload(place, net.users.manager, id, { path: "plugins/late.jar" });
    await vi.waitFor(async () => expect((await AsyncJobModel.findById(jobId).lean())?.status).toBe("error"));
    expect((await AsyncJobModel.findById(jobId).lean())!.result).toMatchObject({ canRetry: false, code: "NETWORK_NOT_FOUND" });
    expect(fake.now.asked).toEqual([]);
    expect(await staged()).toBe(0);
  });

  it("the node refused for now is kept for another try, one it never takes is not", async () => {
    const id = randomUUID();
    await put(id, Buffer.from("jar"));
    fake.now.fail = { on: "files.upload", error: new HostError("BACKUP_BUSY", "A backup of this service is being restored") };
    const first = await ended(await call("finish", "POST", { params: { uploadId: id }, body: { path: "a.jar" } }));
    expect(first).toMatchObject({ status: "error", result: { canRetry: true, code: "BACKUP_BUSY" } });
    expect(await log()).toEqual([]);
    expect(await staged()).toBeGreaterThan(0);
    fake.now.fail = { on: "files.upload", error: new HostError("LINK_REFUSED", "This is a link") };
    const second = await ended(await call("finish", "POST", { params: { uploadId: id }, body: { path: "link-out/a.jar" } }));
    expect(second).toMatchObject({ status: "error", result: { canRetry: false, code: "LINK_REFUSED" } });
    expect(await staged()).toBe(0);
  });
});
