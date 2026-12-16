import { describe, it, expect, vi, beforeEach } from "vitest";
import { HostError } from "@/host/errors";
import { HttpError } from "@/lib/api/errors";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { FakeTemplates } from "./fake-templates";

// The templates of a network: every change is in the network's log before
// it is made, the second of two editors is told, and only a node of this
// network is asked.

const fake = vi.hoisted(() => ({ now: null as unknown as FakeTemplates, online: new Set<string>() }));
vi.mock("@/lib/nodes/cloudnet.service", () => ({
  cloudnetRest: (...a: Parameters<FakeTemplates["rest"]>) => fake.now.rest(...a),
  cloudnetUpload: (...a: Parameters<FakeTemplates["upload"]>) => fake.now.upload(...a),
  cloudnetDownload: (...a: Parameters<FakeTemplates["download"]>) => fake.now.download(...a),
  cloudnetDiskOrder: (...a: Parameters<FakeTemplates["disk"]>) => fake.now.disk(...a),
  assertCloudnetTransfer: async () => {},
}));
vi.mock("@/lib/nodes/presence", async (original) => ({
  ...(await original<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => fake.online.has(id),
}));

setUpNetworkDb();
const service = await import("@/lib/networks/templates.service");
const transfers = await import("@/lib/networks/template-transfers");
const { resolveNetworkAccess } = await import("@/lib/networks/network-access");
const { ProjectLogModel } = await import("@/lib/db/models/project-log");
const { NetworkModel } = await import("@/lib/db/models/network");

const NAME = "local/Lobby/default";
const REF = { storage: "local", prefix: "Lobby", name: "default" };
let net: NetworkFixture;
let nodeId: string;
let user: string;

beforeEach(async () => {
  fake.now = new FakeTemplates();
  fake.now.add(NAME, { "server.properties": "motd=hi", "plugins/a.jar": "a", "plugins/b/c.yml": "c", "pluginsX/d": "d" });
  net = await networkFixture();
  nodeId = await activeCloudnetNode(net.id, "cn-1");
  fake.online = new Set([nodeId]);
  user = net.users.manager;
  transfers.forgetTemplateTransfers();
});

const access = async () => (await resolveNetworkAccess(net.key, user))!;
const place = async (ref: Record<string, unknown> = REF, node: unknown = nodeId) => service.templatePlace(await access(), node, ref as never);
const log = async () =>
  (await ProjectLogModel.find({ projectKey: `_network:${net.id}`, action: /^NETWORK_TEMPLATE/ }).sort({ _id: 1 }).lean()).map((e) => [
    e.action,
    e.details as Record<string, unknown>,
    String(e.actor),
  ] as const);
const changes = () => fake.now.asked.filter((a) => /^(POST|DELETE|UP)/.test(a));

describe("the template a request names", () => {
  it.each([
    { ...REF, storage: ".." }, { ...REF, prefix: "a/b" }, { ...REF, name: "" }, { ...REF, name: "a b" }, { ...REF, name: undefined }, { ...REF, prefix: ["a"] },
  ])("is refused: %j", async (ref) => {
    await expect(place(ref)).rejects.toMatchObject({ statusCode: 400, code: "TEMPLATE_NAME_INVALID" });
    expect(fake.now.asked).toEqual([]);
  });

  it("is on a node of this network that is online, and no other", async () => {
    const other = await networkFixture();
    const foreign = await activeCloudnetNode(other.id, "cn-2");
    fake.online.add(foreign);
    for (const id of [foreign, "x", null, { $ne: null }]) {
      await expect(place(REF, id)).rejects.toMatchObject({ statusCode: 404, code: "NODE_NOT_FOUND" });
      await expect(service.listTemplates(await access(), id)).rejects.toMatchObject({ code: "NODE_NOT_FOUND" });
      await expect(service.transferNow(await access(), id)).rejects.toMatchObject({ code: "NODE_NOT_FOUND" });
    }
    fake.online.clear();
    await expect(place()).rejects.toMatchObject({ statusCode: 409, code: "NODE_OFFLINE" });
    expect(fake.now.asked).toEqual([]);
  });
});

describe("a path in a request", () => {
  it.each(["../x", "/x", "a/..", "a\\b", "a\u0000b", "a\nb", "", null, 5, "a//b"])("is refused: %j", (path) => {
    expect(() => service.templatePathOf(path)).toThrow(expect.objectContaining({ statusCode: 400, code: "PATH_INVALID" }));
  });
});

describe("templates", () => {
  it("are made and deleted, each with its entry, and told when one is there already or not at all", async () => {
    const fresh = await place({ ...REF, name: "new" });
    await service.makeTemplate(fresh, user);
    await expect(service.makeTemplate(fresh, user)).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_EXISTS" });
    await service.removeTemplate(fresh, user);
    await expect(service.removeTemplate(fresh, user)).rejects.toMatchObject({ statusCode: 404, code: "TEMPLATE_NOT_FOUND" });
    // What did nothing left no entry.
    expect(await log()).toEqual([
      ["NETWORK_TEMPLATE_CREATED", expect.objectContaining({ template: "local/Lobby/new", nodeId, nodeName: "cn-1", networkName: "Lobby net" }), user],
      ["NETWORK_TEMPLATE_DELETED", expect.objectContaining({ template: "local/Lobby/new" }), user],
    ]);
  });

  it("are made only in a storage CloudNet names, and never as a side effect", async () => {
    await expect(service.makeTemplate(await place({ ...REF, storage: "s3" }), user)).rejects.toMatchObject({
      statusCode: 404,
      code: "STORAGE_NOT_FOUND",
    });
    expect(changes()).toEqual([]);
    expect(await log()).toEqual([]);
  });

  it("lists the files of one that is there, and 404s one that is not", async () => {
    expect((await service.listTemplateFiles(await place())).entries.map((e) => e.name)).toEqual(["plugins", "pluginsX", "server.properties"]);
    await expect(service.listTemplateFiles(await place({ ...REF, name: "gone" }))).rejects.toMatchObject({ code: "TEMPLATE_NOT_FOUND" });
  });
});

describe("a text file", () => {
  it("is read with its version and saved, in the log with its path", async () => {
    const at = await place();
    const read = await service.readTemplateFile(at, "server.properties");
    expect(read.content).toBe("motd=hi");
    const saved = await service.writeTemplateFile(at, user, "server.properties", "motd=new", read.version);
    expect(fake.now.text(NAME, "server.properties")).toBe("motd=new");
    expect((await service.readTemplateFile(at, "server.properties")).version).toBe(saved.version);
    expect(await log()).toEqual([
      ["NETWORK_TEMPLATE_FILE_WRITTEN", expect.objectContaining({ template: NAME, path: "server.properties", size: 8 }), user],
    ]);
  });

  it("tells the second of two editors that it changed, and writes nothing of theirs", async () => {
    const at = await place();
    const { version } = await service.readTemplateFile(at, "server.properties");
    // At once: only one of them may win.
    const both = await Promise.allSettled([
      service.writeTemplateFile(at, user, "server.properties", "motd=first", version),
      service.writeTemplateFile(at, user, "server.properties", "motd=second", version),
    ]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((both[1] as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: "FILE_CHANGED" });
    expect(fake.now.text(NAME, "server.properties")).toBe("motd=first");
    expect(await log()).toHaveLength(1);
    // Without a version it is replaced: the user said so.
    await service.writeTemplateFile(at, user, "server.properties", "motd=second", undefined);
    expect(fake.now.text(NAME, "server.properties")).toBe("motd=second");
  });

  it("counts as changed when it is gone, and a new one when something is there", async () => {
    const at = await place();
    const { version } = await service.readTemplateFile(at, "server.properties");
    fake.now.templates.get(NAME)!.files.delete("server.properties");
    await expect(service.writeTemplateFile(at, user, "server.properties", "x", version)).rejects.toMatchObject({ code: "FILE_CHANGED" });
    await expect(service.writeTemplateFile(at, user, "plugins/a.jar", "", "none")).rejects.toMatchObject({ code: "FILE_CHANGED" });
    await expect(service.writeTemplateFile(at, user, "plugins", "", "none")).rejects.toMatchObject({ code: "FILE_CHANGED" });
    expect(changes()).toEqual([]);
    await service.writeTemplateFile(at, user, "fresh.txt", "", "none");
    expect(fake.now.text(NAME, "fresh.txt")).toBe("");
  });

  it("is never written to a template that is not there: CloudNet would make it", async () => {
    await expect(service.writeTemplateFile(await place({ ...REF, name: "gone" }), user, "a", "x", undefined)).rejects.toMatchObject({
      code: "TEMPLATE_NOT_FOUND",
    });
    expect(fake.now.templates.has("local/Lobby/gone")).toBe(false);
  });

  it("is not opened when it is no text or too large, and not saved larger than it opens", async () => {
    const at = await place();
    const files = fake.now.templates.get(NAME)!.files;
    files.set("bin", Buffer.from([0xff, 0xfe, 0x00]));
    files.set("nul", Buffer.from("a\u0000b"));
    files.set("big", Buffer.alloc(TEXT_FILE_MAX_BYTES + 1, 97));
    files.set("bom", Buffer.from("\ufeffa"));
    await expect(service.readTemplateFile(at, "bin")).rejects.toMatchObject({ code: "NOT_TEXT" });
    await expect(service.readTemplateFile(at, "nul")).rejects.toMatchObject({ code: "NOT_TEXT" });
    await expect(service.readTemplateFile(at, "big")).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect((await service.readTemplateFile(at, "bom")).content).toBe("\ufeffa");
    await expect(service.writeTemplateFile(at, user, "x", "a".repeat(TEXT_FILE_MAX_BYTES + 1), undefined)).rejects.toMatchObject({ statusCode: 413 });
    for (const [content, seen] of [[5, undefined], [undefined, undefined], ["x", 5], ["x", null]]) {
      await expect(service.writeTemplateFile(at, user, "x", content, seen)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(changes()).toEqual([]);
  });

  it("keeps its entry, marked as failed, when the write fails; and nothing is sent without an entry", async () => {
    const at = await place();
    fake.now.fail = { on: "UP", error: new HostError("FILE_CUT_OFF", "cut") };
    await expect(service.writeTemplateFile(at, user, "a", "x", undefined)).rejects.toMatchObject({ code: "FILE_CUT_OFF" });
    expect((await log())[0][1]).toMatchObject({ path: "a", result: "failed", error: "FILE_CUT_OFF" });

    fake.now.asked = [];
    const down = vi.spyOn(ProjectLogModel, "create").mockRejectedValueOnce(new Error("down") as never);
    await expect(service.writeTemplateFile(at, user, "b", "x", undefined)).rejects.toThrow();
    down.mockRestore();
    expect(changes()).toEqual([]);
  });
});

describe("folders and deleting", () => {
  it("makes a folder once", async () => {
    const at = await place();
    await service.makeFolder(at, user, "worlds");
    await expect(service.makeFolder(at, user, "worlds")).rejects.toMatchObject({ statusCode: 409, code: "FILE_EXISTS" });
    expect((await log()).map(([a, d]) => [a, d.path])).toEqual([["NETWORK_TEMPLATE_FOLDER_CREATED", "worlds"]]);
  });

  it("deletes a file, and every file in a folder but none beside it", async () => {
    const at = await place();
    await service.removeFile(at, user, "server.properties");
    await expect(service.removeFile(at, user, "server.properties")).rejects.toMatchObject({ statusCode: 404 });
    expect(await service.emptyFolder(at, user, "plugins")).toEqual({ files: 2 });
    expect([...fake.now.templates.get(NAME)!.files.keys()]).toEqual(["pluginsX/d"]);
    expect(await service.emptyFolder(at, user, "plugins")).toEqual({ files: 0 });
    expect((await log()).map(([, d]) => [d.path, d.folder, d.count])).toEqual([
      ["server.properties", undefined, undefined],
      ["plugins", true, 2],
    ]);
  });

  it("stops emptying a folder soon after the right to it is gone", async () => {
    const at = await place();
    const now = vi.spyOn(Date, "now");
    const start = Date.now();
    try {
      fake.now.onCall = async (what) => {
        if (!what.startsWith("DELETE")) return;
        await NetworkModel.updateOne({ _id: net.id }, { $pull: { members: { userId: user } } });
        now.mockReturnValue(start + service.RIGHT_AGAIN_MS + 1000);
      };
      await expect(service.emptyFolder(at, user, "plugins")).rejects.toMatchObject({ code: "NETWORK_NOT_FOUND" });
    } finally {
      now.mockRestore();
    }
    // The first of the two was on its way.
    expect(changes()).toHaveLength(1);
    expect((await log())[0][1]).toMatchObject({ path: "plugins", result: "failed", error: "NETWORK_NOT_FOUND" });
  });

  it("refuses a folder with more files than one request deletes", async () => {
    const files = fake.now.templates.get(NAME)!.files;
    for (let i = 0; i <= service.FOLDER_DELETE_MAX; i++) files.set(`many/${i}`, Buffer.from("x"));
    await expect(service.emptyFolder(await place(), user, "many")).rejects.toMatchObject({ statusCode: 409, code: "FOLDER_TOO_LARGE" });
    expect(changes()).toEqual([]);
  });
});

// CloudNet 4.0.0-RC17 deletes the files in a folder a link leads to, wherever it is.
describe("a template with a link in it", () => {
  const LINK = "local/templates/Lobby/default/plugins/b/out";
  const kept = () => {
    expect(changes()).toEqual([]);
    expect(fake.now.templates.get(NAME)!.files.size).toBe(4);
  };

  it("is not deleted, nor is a folder around the link: nothing is sent or logged, and the link is named", async () => {
    fake.now.links.set(nodeId, [LINK]);
    const refusal = { statusCode: 409, code: "TEMPLATE_HAS_LINKS", node: "cn-1", links: [LINK], more: false };
    const at = await place();
    await expect(service.removeTemplate(at, user)).rejects.toMatchObject(refusal);
    await expect(service.emptyFolder(at, user, "plugins")).rejects.toMatchObject(refusal);
    kept();
    expect(await log()).toEqual([]);
  });

  it("gives up no file behind it, and any other", async () => {
    fake.now.links.set(nodeId, [LINK]);
    const at = await place();
    await expect(service.removeFile(at, user, "plugins/b/out/server.jar")).rejects.toMatchObject({ code: "TEMPLATE_HAS_LINKS" });
    kept();
    await service.removeFile(at, user, "plugins/b/c.yml");
    expect(await service.emptyFolder(at, user, "pluginsX")).toEqual({ files: 1 });
  });

  it("may lie behind one itself: then nothing in it is deleted", async () => {
    fake.now.links.set(nodeId, ["local/templates/Lobby"]);
    const at = await place();
    for (const change of [service.removeTemplate(at, user), service.removeFile(at, user, "server.properties"), service.emptyFolder(at, user, "pluginsX")]) {
      await expect(change).rejects.toMatchObject({ code: "TEMPLATE_HAS_LINKS", links: ["local/templates/Lobby"] });
    }
    kept();
  });

  it("is named without what is no text, and says where there may be more", async () => {
    fake.now.links.set(nodeId, ["local/templates/Lobby/default/\u001b[31mred\u202e"]);
    fake.now.looksInPart.add(nodeId);
    await expect(service.removeTemplate(await place(), user)).rejects.toMatchObject({ links: ["local/templates/Lobby/default/red"], more: true });
  });

  it("cannot be ruled out where the node does not say or did not see all: then nothing is deleted either", async () => {
    const unknown = { statusCode: 409, code: "TEMPLATE_LINKS_UNKNOWN", node: "cn-1" };
    const at = await place();
    fake.now.looksInPart.add(nodeId);
    await expect(service.removeTemplate(at, user)).rejects.toMatchObject(unknown);
    fake.now.looksInPart.clear();
    for (const code of ["RUNNER_TOO_OLD", "HOST_UNREACHABLE", "FILES_HELPER_MISSING"]) {
      fake.now.saysNothing.set(nodeId, new HttpError(409, "x", code));
      await expect(service.removeTemplate(at, user), code).rejects.toMatchObject(unknown);
      await expect(service.removeFile(at, user, "server.properties"), code).rejects.toMatchObject(unknown);
      await expect(service.emptyFolder(at, user, "plugins"), code).rejects.toMatchObject(unknown);
    }
    kept();
    expect(await log()).toEqual([]);
  });

  it("is asked for only where the node has the files itself: no other storage of CloudNet's goes through a link", async () => {
    fake.now.add("s3/Lobby/default", { a: "a" });
    fake.now.links.set(nodeId, ["local/templates/Lobby"]);
    await service.removeTemplate(await place({ ...REF, storage: "s3" }), user);
    expect(fake.now.asked).toEqual(["DELETE /api/v3/template/s3/Lobby/default"]);
  });
});

describe("the one large transfer of a node", () => {
  it("is said while it runs, and refuses another download", async () => {
    let end!: () => void;
    const running = transfers.asTransfer(nodeId, { kind: "unpack", template: NAME }, () => new Promise<void>((r) => (end = r)));
    expect(await service.transferNow(await access(), nodeId)).toMatchObject({ kind: "unpack", template: NAME });
    await expect(service.checkTemplateDownload(await place(), user, null)).rejects.toMatchObject({ statusCode: 409, code: "TRANSFER_BUSY" });
    await expect(service.downloadTemplate(await place(), user, null)).rejects.toMatchObject({ code: "TRANSFER_BUSY" });
    // The editor and the list go on.
    expect((await service.readTemplateFile(await place(), "server.properties")).content).toBe("motd=hi");
    end();
    await running;
    expect(await service.transferNow(await access(), nodeId)).toBeNull();
    await service.checkTemplateDownload(await place(), user, null);
  });

  it("lets those that wait in one after the other, also after one that failed", async () => {
    const order: string[] = [];
    const waits: string[] = [];
    const run = (name: string, fail = false) =>
      transfers.asTransfer(
        nodeId,
        { kind: "upload", template: name },
        async () => {
          order.push(`${name}+`);
          await new Promise((r) => setTimeout(r, 5));
          order.push(`${name}-`);
          if (fail) throw new Error(name);
        },
        async () => void waits.push(name),
      );
    const all = await Promise.allSettled([run("a", true), run("b"), run("c")]);
    expect(all.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(order).toEqual(["a+", "a-", "b+", "b-", "c+", "c-"]);
    expect(waits).toEqual(["b", "c"]);
    expect(transfers.transferOf(nodeId)).toBeNull();
  });

  it("says that CloudNet did not pack the template in time", async () => {
    fake.now.fail = { on: "/download", error: new HostError("CLOUDNET_UNREACHABLE", "closed") };
    await expect(service.downloadTemplate(await place(), user, null)).rejects.toMatchObject({ code: "TEMPLATE_PACK_FAILED" });
    const zip = await service.downloadTemplate(await place(), user, null);
    expect([zip.filename, zip.size]).toEqual(["Lobby-default.zip", 6]);
    expect((await service.downloadTemplate(await place(), user, "plugins/a.jar")).filename).toBe("a.jar");
  });
});
