import { describe, it, expect, vi, beforeEach } from "vitest";
import { HostError } from "@/host/errors";
import { FILE_TREE_MAX_ENTRIES } from "@/host/limits";
import { HttpError } from "@/lib/api/errors";
import { FakeTemplates } from "./fake-templates";

// The panel's side of CloudNet's template endpoints: what CloudNet says is
// checked, and nothing it names is passed on that could not be asked for.

const fake = vi.hoisted(() => ({ now: null as unknown as FakeTemplates }));
vi.mock("@/lib/nodes/cloudnet.service", () => ({
  cloudnetRest: (...a: Parameters<FakeTemplates["rest"]>) => fake.now.rest(...a),
  cloudnetUpload: (...a: Parameters<FakeTemplates["upload"]>) => fake.now.upload(...a),
  cloudnetDownload: (...a: Parameters<FakeTemplates["download"]>) => fake.now.download(...a),
}));
const client = await import("@/lib/networks/templates-client");
const ref = { storage: "local", prefix: "Lobby", name: "default" };

beforeEach(() => {
  fake.now = new FakeTemplates();
});

describe("the storages and templates CloudNet names", () => {
  it("are those the panel can ask for; another name is shown as plain text, and not opened", async () => {
    fake.now.add("local/Lobby/default");
    fake.now.add("local/Global/proxy");
    expect(await client.templateStorages("n")).toEqual(["local"]);
    expect(await client.templatesOf("n", "local")).toEqual({
      templates: [
        { prefix: "Global", name: "proxy", usable: true },
        { prefix: "Lobby", name: "default", usable: true },
        { prefix: "with space", name: "red", usable: false },
      ],
      more: false,
    });
  });
});

describe("the list of a template's files", () => {
  it("becomes a tree, folders first, with the folders CloudNet did not name, and without a path out of the template", async () => {
    fake.now.add("local/Lobby/default", { "server.properties": "motd=hi", "plugins/b/config.yml": "a: 1", "plugins/a.jar": "x" });
    fake.now.templates.get("local/Lobby/default")!.folders.add("logs");
    const { entries, leftOut } = await client.templateTree("n", ref);
    expect(leftOut).toBe(1);
    expect(entries.map((e) => [e.path, e.isDirectory])).toEqual([["logs", true], ["plugins", true], ["server.properties", false]]);
    expect(entries[1].children!.map((e) => e.path)).toEqual(["plugins/b", "plugins/a.jar"]);
    expect(entries[2]).toMatchObject({ name: "server.properties", size: 7, modifiedAt: new Date(1_700_000_000_000).toISOString() });
  });

  it.each([
    "/etc/passwd", "../x", "a/../../x", "a\\b", "a\u0000", "a//b", "", 5, null, undefined, { a: 1 },
  ])("leaves out a path that is none inside a template: %j", (path) => {
    expect(client.treeOf([{ path, directory: false, size: 1 }, { path: "ok", directory: false, size: 1 }])).toMatchObject({
      entries: [{ path: "ok" }],
      leftOut: 1,
    });
  });

  it("keeps odd sizes and dates harmless, and refuses a list too long to show", () => {
    const { entries } = client.treeOf([
      { path: "a", directory: false, size: -1, lastModified: "x" },
      { path: "b", directory: false, size: Number.MAX_VALUE, lastModified: 1e300 },
      { path: "b", directory: false, size: 1, lastModified: 1 },
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ size: 0, modifiedAt: new Date(0).toISOString() });
    expect(() => client.treeOf(Array.from({ length: FILE_TREE_MAX_ENTRIES + 1 }, () => ({ path: "a" })))).toThrow(
      expect.objectContaining({ code: "TREE_TOO_LARGE" }),
    );
    const long = "x".repeat(250);
    expect(() =>
      client.treeOf(Array.from({ length: 20_000 }, (_, i) => ({ path: `${long}/${long}${i % 4}`, directory: false }))),
    ).not.toThrow();
    expect(() =>
      client.treeOf(Array.from({ length: 20_000 }, (_, i) => ({ path: `${long}/${long.slice(6)}${i}`, directory: false }))),
    ).toThrow(expect.objectContaining({ code: "TREE_TOO_LARGE" }));
  });
});

describe("the list, as a node may make it up", () => {
  const given = (texts: string[]) => {
    const open: ReadableStreamDefaultController<Uint8Array>[] = [];
    fake.now.download = async () => ({
      size: 0,
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          const text = texts[open.push(controller) - 1];
          if (text !== undefined) {
            controller.enqueue(Buffer.from(text));
            controller.close();
          }
        },
      }),
    });
    return open;
  };

  it.each([
    ["lists in lists", `${"[".repeat(1_000_000)}${"]".repeat(1_000_000)}`],
    ["more values than the files it shows have", `[${"{},".repeat(800_000)}{}]`],
  ])("is not parsed when it is made of %s", async (_what, files) => {
    given([`{"files":${files}}`]);
    const parse = vi.spyOn(JSON, "parse");
    try {
      await expect(client.templateTree("n", ref)).rejects.toMatchObject({ code: "TREE_TOO_LARGE" });
      expect(parse.mock.calls.filter(([text]) => text.length > 100_000)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it("is read one at a time for each node, and the next also after one that failed", async () => {
    const open = given([]);
    const first = client.templateTree("n", ref);
    const second = client.templateTree("n", ref);
    const third = client.templateTree("n", ref);
    const other = client.templateTree("m", ref);
    await vi.waitFor(() => expect(open).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(open).toHaveLength(2);
    const end = (i: number) => {
      open[i].enqueue(Buffer.from('{"files":[]}'));
      open[i].close();
    };
    open[0].error(new Error("gone"));
    await expect(first).rejects.toThrow("gone");
    await vi.waitFor(() => expect(open).toHaveLength(3));
    end(2);
    await second;
    await vi.waitFor(() => expect(open).toHaveLength(4));
    end(3);
    end(1);
    expect(await Promise.all([third, other])).toEqual([{ entries: [], leftOut: 0 }, { entries: [], leftOut: 0 }]);
  });
});

describe("a runner from before templates", () => {
  it("is told to be updated, whichever way it refuses", async () => {
    fake.now.fail = { on: "templateStorage", error: new HostError("PATH_REFUSED", "no") };
    await expect(client.templateStorages("n")).rejects.toMatchObject({ code: "RUNNER_TOO_OLD", statusCode: 409 });
    fake.now.fail = { on: "file/download", error: new HttpError(502, "no", "UNKNOWN_ORDER") };
    await expect(client.templateBytes("n", ref, "a", 10, { kind: "panel" })).rejects.toMatchObject({ code: "RUNNER_TOO_OLD" });
  });
});

describe("a change", () => {
  it("says whether CloudNet made it", async () => {
    expect(await client.createTemplate("n", ref)).toBe(true);
    expect(await client.createTemplate("n", ref)).toBe(false);
    expect(await client.makeTemplateFolder("n", ref, "a")).toBe(true);
    expect(await client.makeTemplateFolder("n", ref, "a")).toBe(false);
    expect(await client.deleteTemplateFile("n", ref, "nothing")).toBe(false);
    expect(await client.deleteTemplate("n", ref)).toBe(true);
    expect(await client.deleteTemplate("n", ref)).toBe(false);
  });
});
