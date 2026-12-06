import { describe, it, expect } from "vitest";
import { ORDER_RESULTS, answerMaxBytes, orderTimeoutMs, TRANSFER_ORDER_TIMEOUT_MS } from "@/host/protocol/messages";
import { FILE_TREE_MAX_NODES, parseAddonList, parseFileRead, parseFileTree } from "@/host/protocol/results";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";

// What a runner answers about a server's files is untrusted in the panel:
// the shape, every length and count, and paths that are what the panel
// would name itself. Anything else fails the order.

const file = (name: string, path = name) => ({ name, path, isDirectory: false, size: 1, modifiedAt: 1 });
const folder = (name: string, children: unknown[], path = name) => ({
  name,
  path,
  isDirectory: true,
  size: 0,
  modifiedAt: 1,
  children,
});

describe("a file tree from a runner", () => {
  it("is taken as it is when every path is its folder's and its name", () => {
    const tree = [folder("config", [file("a.toml", "config/a.toml"), folder("deep", [], "config/deep")]), file("b.txt")];
    expect(parseFileTree(tree)).toEqual(tree);
    expect(ORDER_RESULTS["files.tree"](tree)).toEqual(tree);
  });

  it("keeps the mark of a folder not all of whose entries are listed", () => {
    const tree = [{ ...folder("logs", [file("a.log", "logs/a.log")]), truncated: true }];
    expect(parseFileTree(tree)).toEqual(tree);
    expect(parseFileTree([{ ...folder("logs", []), truncated: false }])).toEqual([folder("logs", [])]);
  });

  it.each([
    ["a cut mark that is not true or false", [{ ...folder("logs", []), truncated: "yes" }]],
    ["a cut mark on a file", [{ ...file("a"), truncated: true }]],
    ["a path that is not its name", [file("a.txt", "../a.txt")]],
    ["a path in another folder", [folder("config", [file("a.toml", "other/a.toml")])]],
    ["a name with a slash", [file("a/b", "a/b")]],
    ["a name with a NUL", [file("a\u0000b")]],
    ["the name ..", [file("..")]],
    ["an empty name", [file("")]],
    ["a name of 256 characters", [file("x".repeat(256))]],
    ["a file with entries", [{ ...file("a"), children: [] }]],
    ["a field more", [{ ...file("a"), mode: 0o777 }]],
    ["a negative size", [{ ...file("a"), size: -1 }]],
    ["not a list", { a: 1 }],
  ])("is refused with %s", (_what, tree) => {
    expect(() => parseFileTree(tree)).toThrow();
  });

  it("is refused when it has more entries than a runner sends", () => {
    const many = Array.from({ length: FILE_TREE_MAX_NODES + 1 }, (_, i) => file(`f${i}`));
    expect(() => parseFileTree(many)).toThrow(/at most|too large/);
  });

  it("is refused when its entries in all folders are more than a runner sends", () => {
    const half = (name: string) =>
      folder(name, Array.from({ length: FILE_TREE_MAX_NODES / 2 }, (_, i) => file(`f${i}`, `${name}/f${i}`)));
    expect(() => parseFileTree([half("a"), half("b")])).toThrow(/too large/);
  });

  it("is refused when it is deeper than the host lists", () => {
    let tree: unknown[] = [];
    let path = "";
    const names = Array.from({ length: 9 }, (_, i) => `d${i}`);
    const paths = names.map((name) => (path = path ? `${path}/${name}` : name));
    for (let i = names.length - 1; i >= 0; i--) tree = [folder(names[i], tree, paths[i])];
    expect(() => parseFileTree(tree)).toThrow(/deep/);
  });

  it("may be as large as an answer of its order", () => {
    expect(answerMaxBytes("files.tree")).toBe(8 * 1024 * 1024);
  });
});

describe("a file read from a runner", () => {
  it("is text of at most the editor's size", () => {
    expect(parseFileRead({ content: "a = 1", size: 5 })).toEqual({ content: "a = 1", size: 5 });
    expect(() => parseFileRead({ content: "x".repeat(TEXT_FILE_MAX_BYTES + 1), size: 1 })).toThrow();
    expect(() => parseFileRead({ content: 5, size: 1 })).toThrow();
    expect(() => parseFileRead({ content: "a", size: TEXT_FILE_MAX_BYTES + 1 })).toThrow();
  });
});

describe("add-ons from a runner", () => {
  const addon = { name: "a", filename: "a.jar", size: 1, modifiedAt: 1, enabled: true };

  it("are plain names with a size, a time and a state", () => {
    expect(parseAddonList([addon])).toEqual([addon]);
    expect(ORDER_RESULTS["addons.upload"](addon)).toEqual(addon);
    for (const filename of ["../a.jar", "mods/a.jar", "", ".."]) {
      expect(() => parseAddonList([{ ...addon, filename }])).toThrow();
    }
    expect(() => parseAddonList([{ ...addon, enabled: "yes" }])).toThrow();
    expect(() => parseAddonList(Array.from({ length: 10_001 }, () => addon))).toThrow();
  });
});

describe("orders that move a file", () => {
  it("wait as long as a transfer may take; the node's absence ends them sooner", () => {
    for (const type of ["files.upload", "files.download", "files.downloadZip", "addons.upload"] as const) {
      expect(orderTimeoutMs(type, {})).toBe(TRANSFER_ORDER_TIMEOUT_MS);
    }
    expect(orderTimeoutMs("files.read", {})).toBe(30_000);
  });

  it("answer nothing but that they are done", () => {
    for (const type of ["files.write", "files.remove", "files.move", "files.upload", "files.download"] as const) {
      expect(ORDER_RESULTS[type](undefined)).toBeUndefined();
      expect(() => ORDER_RESULTS[type]({ secret: 1 })).toThrow();
    }
  });
});
