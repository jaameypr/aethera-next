import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { NextRequest } from "next/server";
import { HostError } from "@/host/errors";
import { madeZip } from "../host/made-zip";
import { activeCloudnetNode, callRoute, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { FakeTemplates } from "./fake-templates";

// The routes of a network's templates, as a browser asks them: who may, that
// a download is never shown as a page, and an upload from its first piece to
// the files in the template.

const fake = vi.hoisted(() => ({ now: null as unknown as FakeTemplates }));
vi.mock("@/lib/nodes/cloudnet.service", () => ({
  cloudnetRest: (...a: Parameters<FakeTemplates["rest"]>) => fake.now.rest(...a),
  cloudnetUpload: (...a: Parameters<FakeTemplates["upload"]>) => fake.now.upload(...a),
  cloudnetDownload: (...a: Parameters<FakeTemplates["download"]>) => fake.now.download(...a),
  cloudnetDiskOrder: (...a: Parameters<FakeTemplates["disk"]>) => fake.now.disk(...a),
  assertCloudnetTransfer: async () => {},
}));
vi.mock("@/lib/nodes/presence", async (original) => ({
  ...(await original<typeof import("@/lib/nodes/presence")>()),
  isOnline: () => true,
}));

setUpNetworkDb();

const NAME = "local/Lobby/default";
let root: string;
let net: NetworkFixture;
let node: string;
let routes: Record<"list" | "template" | "copy" | "files" | "download" | "upload" | "finish" | "transfer", Record<string, unknown>>;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-template-uploads-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backups");
  routes = {
    list: await import("@/app/api/networks/[key]/templates/route"),
    transfer: await import("@/app/api/networks/[key]/templates/transfer/route"),
    template: await import("@/app/api/networks/[key]/templates/[storage]/[prefix]/[name]/route"),
    copy: await import("@/app/api/networks/[key]/templates/[storage]/[prefix]/[name]/copy/route"),
    files: await import("@/app/api/networks/[key]/templates/[storage]/[prefix]/[name]/files/route"),
    download: await import("@/app/api/networks/[key]/templates/[storage]/[prefix]/[name]/download/route"),
    upload: await import("@/app/api/networks/[key]/templates/[storage]/[prefix]/[name]/uploads/[uploadId]/route"),
    finish: await import("@/app/api/networks/[key]/templates/[storage]/[prefix]/[name]/uploads/[uploadId]/finish/route"),
  };
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
  ({ AsyncJobModel } = await import("@/lib/db/models/async-job"));
  ({ NetworkModel } = await import("@/lib/db/models/network"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

beforeEach(async () => {
  fake.now = new FakeTemplates();
  fake.now.add(NAME, { "server.properties": "motd=hi", "plugins/a b#.jar": "jar" });
  (await import("@/lib/networks/template-transfers")).forgetTemplateTransfers();
  net = await networkFixture();
  node = await activeCloudnetNode(net.id, "cn-1");
});

type Over = { user?: string | null; params?: Record<string, string>; query?: Record<string, string>; body?: unknown };
function call(route: keyof typeof routes, method: string, o: Over = {}): Promise<Response> {
  return callRoute(routes[route][method], {
    method,
    user: o.user === undefined ? net.users.manager : o.user,
    params: { key: net.key, storage: "local", prefix: "Lobby", name: "default", ...o.params },
    url: `/api/networks/x/templates?${new URLSearchParams({ node, ...o.query })}`,
    body: o.body,
  });
}

/** Sends `bytes` as one piece, as the browser does. */
async function put(uploadId: string, bytes: Buffer, purpose = "template-file", o: Over & { size?: number; offset?: number } = {}) {
  const user = o.user ?? net.users.manager;
  const req = new NextRequest(`http://localhost:3000/x?${new URLSearchParams({ node })}`, {
    method: "PUT",
    headers: {
      cookie: await cookieFor(user),
      "x-upload-offset": String(o.offset ?? 0),
      "x-upload-size": String(o.size ?? bytes.byteLength),
      "x-upload-purpose": purpose,
    },
    body: new Uint8Array(bytes),
  });
  const params = { key: net.key, storage: "local", prefix: "Lobby", name: "default", uploadId, ...o.params };
  return (routes.upload.PUT as (r: NextRequest, c: unknown) => Promise<Response>)(req, { params: Promise.resolve(params) });
}

async function jobOf(res: Response) {
  expect(res.status).toBe(202);
  const { jobId } = (await res.json()) as { jobId: string };
  return vi.waitFor(
    async () => {
      const job = await AsyncJobModel.findById(jobId).lean();
      if (!job || job.status === "running") throw new Error("still running");
      return job as unknown as { status: string; error?: string; result?: Record<string, unknown> };
    },
    { timeout: 10_000, interval: 25 },
  );
}
const staged = async () => (await readdir(path.join(root, "run", ".uploads-in-pieces")).catch(() => [])).length;
const log = async () =>
  (await ProjectLogModel.find({ action: /^NETWORK_TEMPLATE/ }).sort({ _id: 1 }).lean()).map((e) => [e.action, e.details as Record<string, unknown>] as const);

describe("who may", () => {
  it("is a manager and above; nobody else reads a template either, whatever their global rights", async () => {
    const each: [keyof typeof routes, string, Over][] = [
      ["list", "GET", {}],
      ["list", "POST", { body: { node, storage: "local", prefix: "A", name: "b" } }],
      ["transfer", "GET", {}],
      ["template", "DELETE", {}],
      ["copy", "POST", {}],
      ["files", "GET", {}],
      ["files", "GET", { query: { path: "server.properties" } }],
      ["files", "PUT", { body: { path: "a", content: "x" } }],
      ["files", "POST", { body: { folder: "a" } }],
      ["files", "DELETE", { query: { path: "server.properties", kind: "file" } }],
      ["download", "GET", {}],
      ["upload", "GET", { params: { uploadId: randomUUID() } }],
      ["upload", "DELETE", { params: { uploadId: randomUUID() } }],
      ["finish", "POST", { params: { uploadId: randomUUID() }, body: {} }],
    ];
    for (const [route, method, o] of each) {
      expect((await call(route, method, { ...o, user: net.users.viewer })).status, `${method} ${route}`).toBe(403);
      expect((await call(route, method, { ...o, user: net.users.superadmin })).status, `${method} ${route}`).toBe(404);
      expect((await call(route, method, { ...o, user: null })).status, `${method} ${route}`).toBe(401);
    }
    expect((await put(randomUUID(), Buffer.from("x"), "template-file", { user: net.users.viewer })).status).toBe(403);
    expect(fake.now.asked).toEqual([]);
    expect(await log()).toEqual([]);
    expect((await call("list", "GET")).status).toBe(200);
  });
});

describe("a name or path out of the template", () => {
  it("is refused by every route, and CloudNet is asked nothing", async () => {
    for (const part of ["..", "%2E%2E", "a/b", "a\\b", ".hidden", ""]) {
      const res = await call("files", "GET", { params: { prefix: part } });
      expect([res.status, (await res.json()).code], part).toEqual([400, "TEMPLATE_NAME_INVALID"]);
    }
    for (const file of ["/etc/passwd", "../../../../config.json", "a/../../x", "a\\..\\b", "a\u0000", "a\n", ""]) {
      const answers = [
        await call("files", "GET", { query: { path: file } }),
        await call("files", "PUT", { body: { path: file, content: "x" } }),
        await call("files", "POST", { body: { folder: file } }),
        await call("files", "DELETE", { query: { path: file, kind: "file" } }),
        await call("files", "DELETE", { query: { path: file, kind: "folder" } }),
        await call("download", "GET", { query: { path: file } }),
        await call("download", "GET", { query: { path: file, check: "1" } }),
      ];
      for (const res of answers) expect([res.status, (await res.json()).code], JSON.stringify(file)).toEqual([400, "PATH_INVALID"]);
    }
    expect(fake.now.asked).toEqual([]);
  });
});

describe("a template with a link in it", () => {
  it("stays, and the answer names the node and the link for the page", async () => {
    const link = "local/templates/Lobby/default/world";
    fake.now.links.set(node, [link]);
    const res = await call("template", "DELETE");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "TEMPLATE_HAS_LINKS", node: "cn-1", links: [link], more: false });
    fake.now.links.clear();
    fake.now.saysNothing.set(node, new HostError("HELPER_UNREACHABLE", "/opt/cloudnet/secret"));
    const unknown = await (await call("template", "DELETE")).text();
    expect(JSON.parse(unknown)).toMatchObject({ code: "TEMPLATE_LINKS_UNKNOWN", node: "cn-1" });
    expect(unknown).not.toContain("secret");
    expect(fake.now.templates.has(NAME)).toBe(true);
  });
});

describe("a download", () => {
  it("is a file to save, never a page, whatever is in it", async () => {
    fake.now.add(NAME, { 'x"\r\ny.html': "", "page'.html": "<script>alert(1)</script>" });
    const res = await call("download", "GET", { query: { path: "page'.html" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''page%27.html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("<script>alert(1)</script>");
  });

  it("of the whole template is its zip", async () => {
    expect(await (await call("download", "GET", { query: { check: "1" } })).json()).toEqual({ ok: true });
    const res = await call("download", "GET");
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''Lobby-default.zip");
    expect(await res.text()).toBe("PK zip");
    expect((await call("download", "GET", { params: { name: "gone" } })).status).toBe(404);
    expect((await call("download", "GET", { query: { path: "gone", check: "1" } })).status).toBe(404);
  });
});

describe("the editor's file", () => {
  it("answers 409 to the second of two who save", async () => {
    const { version } = await (await call("files", "GET", { query: { path: "server.properties" } })).json();
    expect((await call("files", "PUT", { body: { path: "server.properties", content: "1", seen: version } })).status).toBe(200);
    const second = await call("files", "PUT", { body: { path: "server.properties", content: "2", seen: version } });
    expect([second.status, (await second.json()).code]).toEqual([409, "FILE_CHANGED"]);
  });
});

describe("an uploaded file", () => {
  it("arrives in pieces and is put in place by a job, in the log with its path", async () => {
    const id = randomUUID();
    const bytes = Buffer.from([0, 255, 1, 254, 2]);
    expect(await (await put(id, bytes.subarray(0, 2), "template-file", { size: 5 })).json()).toEqual({ size: 2 });
    const early = await call("finish", "POST", { params: { uploadId: id }, body: { path: "plugins/new.jar" } });
    expect(early.status).toBe(409);
    await put(id, bytes.subarray(2), "template-file", { size: 5, offset: 2 });
    expect(await (await call("upload", "GET", { params: { uploadId: id } })).json()).toEqual({ size: 5 });

    const job = await jobOf(await call("finish", "POST", { params: { uploadId: id }, body: { path: "plugins/new.jar" } }));
    expect(job).toMatchObject({ status: "done", result: { path: "plugins/new.jar" } });
    expect(fake.now.templates.get(NAME)!.files.get("plugins/new.jar")!.equals(bytes)).toBe(true);
    expect(await log()).toEqual([["NETWORK_TEMPLATE_FILE_WRITTEN", expect.objectContaining({ path: "plugins/new.jar", size: 5, template: NAME })]]);
    expect(await staged()).toBe(0);
  });

  it("is nobody else's, and no other template's", async () => {
    const id = randomUUID();
    await put(id, Buffer.from("x"));
    fake.now.add("local/Lobby/other");
    for (const o of [{ user: net.users.admin }, { params: { name: "other" } }]) {
      const over = { ...o, params: { uploadId: id, ...("params" in o ? o.params : {}) } };
      expect((await call("upload", "GET", over)).status).toBe(404);
      expect((await call("finish", "POST", { ...over, body: { path: "a" } })).status).toBe(404);
    }
    expect((await call("finish", "POST", { params: { uploadId: id }, body: { path: "../a" } })).status).toBe(400);
    expect((await call("upload", "DELETE", { params: { uploadId: id } })).status).toBe(204);
    expect(await staged()).toBe(0);
  });

  it("is refused before it is read when it is too large, or for something else", async () => {
    expect((await put(randomUUID(), Buffer.from("x"), "template-file", { size: 1024 ** 3 + 1 })).status).toBe(413);
    expect((await put(randomUUID(), Buffer.from("x"), "world")).status).toBe(400);
    expect((await put("../../x", Buffer.from("x"))).status).toBe(400);
    expect(await staged()).toBe(0);
  });

  it("is not put in place for someone who lost the right meanwhile", async () => {
    const id = randomUUID();
    await put(id, Buffer.from("x"));
    const { asTransfer } = await import("@/lib/networks/template-transfers");
    let end!: () => void;
    const other = asTransfer(node, { kind: "pack", template: NAME }, () => new Promise<void>((r) => (end = r)));
    const finishing = await call("finish", "POST", { params: { uploadId: id }, body: { path: "late.jar" } });
    await NetworkModel.updateOne({ _id: net.id }, { $pull: { members: { role: "manager" } } });
    end();
    await other;
    const job = await jobOf(finishing);
    expect(job).toMatchObject({ status: "error", result: { canRetry: false } });
    expect(fake.now.text(NAME, "late.jar")).toBeUndefined();
    expect(await log()).toEqual([]);
  });

  it("is kept for another finish when CloudNet was away", async () => {
    const id = randomUUID();
    await put(id, Buffer.from("x"));
    fake.now.fail = { on: "UP", error: new HostError("CLOUDNET_UNREACHABLE", "away") };
    const again = { params: { uploadId: id }, body: { path: "a.jar" } };
    expect(await jobOf(await call("finish", "POST", again))).toMatchObject({
      status: "error",
      result: { canRetry: true, code: "CLOUDNET_UNREACHABLE" },
    });
    expect(await jobOf(await call("finish", "POST", again))).toMatchObject({ status: "done" });
    expect(fake.now.text(NAME, "a.jar")).toBe("x");
  });
});

describe("a zip", () => {
  const unpack = async (zip: Buffer, name?: unknown) => {
    const id = randomUUID();
    expect((await put(id, zip, "template-zip")).status).toBe(200);
    return jobOf(await call("finish", "POST", { params: { uploadId: id }, body: { name } }));
  };

  it("is logged with its name and what is in it, the plugins first, and how many more there are", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `config/${i}.yml`, data: "x" }));
    await unpack(madeZip([...many, { name: "plugins/Late.JAR", data: "x" }, { name: "mods/b.jar", data: "x" }]), "pack.zip");
    const [[, details]] = await log();
    expect(details).toMatchObject({ zip: "pack.zip", count: 42 });
    expect(details.paths).toHaveLength(30);
    expect((details.paths as string[]).slice(0, 3)).toEqual(["plugins/Late.JAR", "mods/b.jar", "config/0.yml"]);
  });

  it("is logged without a name where the browser gave none that is a text, and with a long one cut", async () => {
    await unpack(madeZip([{ name: "a", data: "x" }]), { $ne: 1 });
    await unpack(madeZip([{ name: "b", data: "x" }]), "n".repeat(300));
    expect((await log()).map(([, d]) => d.zip)).toEqual(["", "n".repeat(255)]);
  });

  it("is written no further once the right to it is gone, and let go of", async () => {
    const now = vi.spyOn(Date, "now");
    const start = Date.now();
    let job;
    try {
      fake.now.onCall = async (what) => {
        if (!what.startsWith("UP") || now.getMockImplementation()) return;
        await NetworkModel.updateOne({ _id: net.id, "members.userId": net.users.manager }, { $set: { "members.$.role": "viewer" } });
        now.mockImplementation(() => start + 40_000);
      };
      job = await unpack(madeZip([{ name: "a", data: "1" }, { name: "b", data: "2" }, { name: "c", data: "3" }]), "x.zip");
    } finally {
      now.mockRestore();
    }
    expect(job).toMatchObject({ status: "error", result: { canRetry: false, code: "NETWORK_FORBIDDEN", written: 1, of: 3 } });
    expect([fake.now.text(NAME, "a"), fake.now.text(NAME, "b")]).toEqual(["1", undefined]);
    expect((await log())[0][1]).toMatchObject({ result: "failed", error: "NETWORK_FORBIDDEN" });
    expect(await staged()).toBe(0);
  });

  it("is unpacked into the template: what is there is replaced, the rest stays", async () => {
    const job = await unpack(
      madeZip([{ name: "server.properties", data: "motd=zip" }, { name: "config/" }, { name: "plugins/b.jar", data: "b".repeat(50) }]),
    );
    expect(job).toMatchObject({ status: "done", result: { files: 2 } });
    expect(fake.now.text(NAME, "server.properties")).toBe("motd=zip");
    expect(fake.now.text(NAME, "plugins/b.jar")).toBe("b".repeat(50));
    expect(fake.now.text(NAME, "plugins/a b#.jar")).toBe("jar");
    expect(fake.now.asked.some((a) => a.includes("deploy"))).toBe(false);
    expect(await log()).toEqual([["NETWORK_TEMPLATE_UNPACKED", expect.objectContaining({ template: NAME, count: 2, size: 58 })]]);
    expect(await staged()).toBe(0);
  });

  it.each([
    ["ZIP_NAME", [{ name: "ok.txt", data: "x" }, { name: "../../config.json", data: "x" }]],
    ["ZIP_NAME", [{ name: "/etc/cron.d/x", data: "x" }]],
    ["ZIP_NAME", [{ name: "a\\..\\..\\b", data: "x" }]],
    ["ZIP_LINK", [{ name: "ok.txt", data: "x" }, { name: "plugins", data: "/opt/cloudnet", mode: 0o120777 }]],
    ["ZIP_UNREADABLE", null],
  ])("is refused whole, with nothing written and nothing logged: %s", async (code, entries) => {
    const job = await unpack(entries ? madeZip(entries) : Buffer.from("no zip at all"));
    expect(job).toMatchObject({ status: "error", result: { canRetry: false, code } });
    expect(fake.now.asked).toEqual([]);
    expect(await log()).toEqual([]);
    expect(await staged()).toBe(0);
  });

  it("says how far it came when CloudNet stops in the middle", async () => {
    fake.now.fail = { on: "UP", error: new HostError("CLOUDNET_UNREACHABLE", "away"), after: 1 };
    const job = await unpack(madeZip([{ name: "a", data: "1" }, { name: "b", data: "2" }, { name: "c", data: "3" }]));
    expect(job).toMatchObject({ status: "error", result: { canRetry: true, written: 1, of: 3, code: "CLOUDNET_UNREACHABLE" } });
    expect((await log())[0][1]).toMatchObject({ result: "failed", error: "CLOUDNET_UNREACHABLE" });
  });
});
