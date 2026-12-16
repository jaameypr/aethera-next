import { describe, it, expect } from "vitest";
import {
  CLOUDNET_FILES_ORDERS,
  filePath,
  isFileName,
  isServiceName,
  parseBackupKept,
  parseBackupList,
  parseFileAt,
  parseFileDownload,
  parseFileRename,
  parseFileUpload,
  parseFileWrite,
  parseFolderAt,
  parseFolderList,
  parseLinksFound,
  parseTemplateAt,
} from "@/host/protocol/cloudnet-files";
import { CLOUDNET_ORDERS, ORDER_RESULTS, answerMaxBytes, orderTimeoutMs, ordersFor } from "@/host/protocol/messages";
import { FILES_ASK_MAX_MS, FILES_REMOVE_MAX_MS } from "@/host/cloudnet/files/client";
import { parseFilesRequest, filesRequestLine } from "@/host/cloudnet/files/request";

// What the panel and a CloudNet runner say about the files and backups of a
// static service: every path is refused that is not one inside the
// service's folder, whichever side reads it.

const ID = "0123456789abcdef01234567";
const SERVICE = "Survival-1";

describe("a path inside a service's folder", () => {
  it("is names with a slash between them", () => {
    expect(filePath("server.properties")).toEqual(["server.properties"]);
    expect(filePath("plugins/Ess entials/config.yml")).toEqual(["plugins", "Ess entials", "config.yml"]);
    expect(filePath("wörld/…")).toEqual(["wörld", "…"]);
    // A backslash is a letter like any other on Linux.
    expect(filePath("a\\b")).toEqual(["a\\b"]);
  });

  it.each(["..", "../config.json", "plugins/../../x", "plugins/..", ".", "./x", "a/./b"])("never goes up or stays: %s", (p) => {
    expect(() => filePath(p)).toThrow();
  });

  it.each(["/etc/passwd", "/", "a//b", "a/", "\\\u0000", "a\u0000b", "a\nb", "a\u007f"])("is never absolute, empty or with a control character: %j", (p) => {
    expect(() => filePath(p)).toThrow();
  });

  it("never leads into CloudNet's own folder, whose wrapper.json holds a key", () => {
    expect(() => filePath(".wrapper")).toThrow(/CloudNet's own/);
    expect(() => filePath(".wrapper/wrapper.json")).toThrow(/CloudNet's own/);
    expect(filePath("plugins/.wrapper")).toEqual(["plugins", ".wrapper"]);
  });

  it("has an end: in length, in depth, and of each name", () => {
    expect(() => filePath("a/".repeat(64) + "a")).toThrow(/too deeply/);
    expect(() => filePath("x".repeat(256))).toThrow();
    expect(isFileName("ö".repeat(128))).toBe(false);
    expect(isFileName("ö".repeat(127))).toBe(true);
    expect(() => filePath("x/".repeat(2100) + "x")).toThrow();
  });

  it("is empty only where the folder itself is meant", () => {
    expect(filePath("", { folderItself: true })).toEqual([]);
    expect(() => filePath("")).toThrow();
    expect(() => filePath(["a"])).toThrow();
  });
});

describe("a service's name", () => {
  it("is one folder, and never one of the node's own, which start with a dot", () => {
    for (const name of ["Survival-1", "lobby_2", "a.b-1"]) expect(isServiceName(name), name).toBe(true);
    for (const name of ["", ".", "..", ".aethera-old-1", "__proto__", "a/1", "a\\b", "a b", "ä", "a\n", "x".repeat(121), 5, null]) {
      expect(isServiceName(name), String(name)).toBe(false);
    }
  });
});

describe("the arguments of the orders", () => {
  it("are exactly their fields", () => {
    expect(parseFileAt({ service: SERVICE, path: "a/b" })).toEqual({ service: SERVICE, path: ["a", "b"] });
    expect(() => parseFileAt({ service: SERVICE, path: "a", node: "x" })).toThrow();
    expect(() => parseFileAt({ service: SERVICE, path: "" })).toThrow();
    expect(parseFolderAt({ service: SERVICE, path: "" })).toEqual({ service: SERVICE, path: [] });
    expect(() => parseFolderAt({ service: "../x", path: "" })).toThrow();
    expect(() => parseFileWrite({ service: SERVICE, path: "a", content: 5 })).toThrow();
    expect(() => parseFileWrite({ service: SERVICE, path: "a", content: "ö".repeat(3 * 1024 * 1024) })).toThrow();
    expect(parseFileUpload({ service: SERVICE, path: "a", transfer: "x".repeat(22), size: 3 })).toMatchObject({ size: 3 });
    expect(() => parseFileUpload({ service: SERVICE, path: "a", transfer: "../x" })).toThrow();
    expect(() => parseFileDownload({ service: SERVICE, path: "a", transfer: 1 })).toThrow();
  });

  it("name a template and a path in it, where links are looked for", () => {
    const at = { prefix: "Lobby", name: "default", path: "", below: true };
    expect(parseTemplateAt(at)).toEqual({ ...at, path: [] });
    // A service's own folders are none of a template's: it may hold files of that name.
    expect(parseTemplateAt({ ...at, path: ".wrapper/a b.yml", below: false })).toEqual({ ...at, path: [".wrapper", "a b.yml"], below: false });
    for (const bad of [
      { ...at, prefix: ".." }, { ...at, name: "a/b" }, { ...at, name: "" }, { ...at, path: "../x" }, { ...at, path: "/etc" }, { ...at, path: "a//b" },
      { ...at, path: 5 }, { ...at, below: "yes" }, { ...at, storage: "local" }, { prefix: "Lobby", name: "default", path: "" },
      // Without what is below it, a path that names nothing asks for nothing.
      { ...at, below: false },
    ]) {
      expect(() => parseTemplateAt(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("never move a folder into itself", () => {
    expect(() => parseFileRename({ service: SERVICE, from: "a", to: "a/b" })).toThrow();
    expect(() => parseFileRename({ service: SERVICE, from: "a", to: "a" })).toThrow();
    expect(parseFileRename({ service: SERVICE, from: "a", to: "ab" })).toEqual({ service: SERVICE, from: ["a"], to: ["ab"] });
  });
});

describe("the files helper's request", () => {
  it("reads what the runner writes, and checks it all again", () => {
    const r = { op: "rename", service: SERVICE, path: ["a", "b"], to: ["c"] } as const;
    expect(parseFilesRequest(filesRequestLine({ ...r, path: [...r.path], to: [...r.to] }).trim())).toEqual(r);
    const limits = { entries: 3, bytes: 10 };
    expect(parseFilesRequest(JSON.stringify({ op: "unpack", service: SERVICE, backup: ID, limits }))).toEqual({ op: "unpack", service: SERVICE, backup: ID, limits });
    for (const bad of [
      { op: "read", service: "../..", path: "a", text: true },
      { op: "read", service: SERVICE, path: "../../config.json", text: true },
      { op: "read", service: SERVICE, path: ".wrapper/wrapper.json", text: true },
      { op: "write", service: SERVICE, path: "" },
      { op: "remove", service: SERVICE, path: "" },
      { op: "swap", service: SERVICE, backup: "../x" },
      { op: "exec", service: SERVICE, path: "a" },
      { op: "list", service: SERVICE, path: "", root: "/" },
      { op: "clear", service: SERVICE },
      { op: "links", prefix: "..", name: "services", path: "", below: true },
      { op: "links", prefix: "Lobby", name: "default", path: "../../../../etc", below: true },
      { op: "links", prefix: "Lobby", name: "default", path: "", below: true, service: SERVICE },
      { op: "unpack", service: SERVICE, backup: ID, limits: { entries: -1, bytes: 1 } },
    ]) {
      expect(() => parseFilesRequest(JSON.stringify(bad)), JSON.stringify(bad)).toThrow();
    }
    const links = { op: "links", prefix: "Lobby", name: "default", path: ["a", "b"], below: false } as const;
    expect(parseFilesRequest(filesRequestLine({ ...links, path: [...links.path] }).trim())).toEqual(links);
    expect(() => parseFilesRequest("nonsense")).toThrow();
  });
});

describe("what a node answers", () => {
  it("is refused when a name in a list is a path, or a field is more than it may be", () => {
    const entry = { name: "a", kind: "file", size: 1, modifiedAt: 5 };
    expect(parseFolderList({ entries: [entry], truncated: false }).entries).toEqual([entry]);
    for (const bad of [{ ...entry, name: "../a" }, { ...entry, kind: "x" }, { ...entry, size: -1 }, { ...entry, more: 1 }]) {
      expect(() => parseFolderList({ entries: [bad], truncated: false })).toThrow();
    }
    expect(() => parseFolderList({ entries: Array(5001).fill(entry), truncated: true })).toThrow();
  });

  it("names the links of a template, few and short, and whether it looked everywhere", () => {
    const found = { links: ["local/templates/Lobby/default/world"], whole: true };
    expect(parseLinksFound(found)).toEqual(found);
    for (const bad of [
      { links: [], whole: "yes" }, { links: [5], whole: true }, { links: [""], whole: true }, { links: ["x".repeat(600)], whole: true },
      { links: Array(11).fill("x"), whole: false }, { links: "x", whole: true }, { links: [] }, { ...found, more: 1 },
    ]) {
      expect(() => parseLinksFound(bad), JSON.stringify(bad).slice(0, 80)).toThrow();
    }
  });

  it("names backups by their id and their service", () => {
    const kept = { backup: ID, service: SERVICE, createdAt: 1, size: 5, sha256: "a".repeat(64), entries: 2, bytes: 9, skipped: 0, cut: 0, saved: "saved" };
    expect(parseBackupKept(kept)).toEqual(kept);
    expect(() => parseBackupKept({ ...kept, backup: "x" })).toThrow();
    expect(() => parseBackupKept({ ...kept, saved: "yes" })).toThrow();
    expect(() => parseBackupKept({ ...kept, sha256: "A".repeat(64) })).toThrow();
    const left = { backup: ID, service: SERVICE, start: true, maintenance: "Survival" };
    const list = { backups: [kept], running: [{ backup: ID, service: SERVICE, work: "restore" }], left: [left] };
    expect(parseBackupList(list)).toEqual(list);
    expect(() => parseBackupList({ ...list, running: [{ backup: ID, service: SERVICE, work: "delete" }] })).toThrow();
    for (const bad of [{ ...left, service: "../x" }, { ...left, maintenance: "x".repeat(200) }, { ...left, start: 1 }, { ...left, more: 1 }]) {
      expect(() => parseBackupList({ ...list, left: [bad] }), JSON.stringify(bad).slice(0, 80)).toThrow();
    }
    expect(() => parseBackupList({ ...list, left: Array(65).fill(left) })).toThrow();
  });
});

describe("the orders", () => {
  it("are a CloudNet runner's only, each with its answer and a time", () => {
    for (const type of CLOUDNET_FILES_ORDERS) {
      expect(CLOUDNET_ORDERS).toContain(type);
      expect(ordersFor("cloudnet").has(type)).toBe(true);
      expect(ordersFor("servers").has(type)).toBe(false);
      expect(ORDER_RESULTS[type]).toBeTypeOf("function");
      expect(orderTimeoutMs(type, {})).toBeGreaterThanOrEqual(90_000);
    }
    expect(answerMaxBytes("cloudnet.files.list")).toBe(4 * 1024 * 1024);
  });

  it("take less time on the node than the panel waits for them", () => {
    for (const type of ["list", "read", "write", "mkdir", "rename", "links"] as const) {
      expect(orderTimeoutMs(`cloudnet.files.${type}`, {})).toBeGreaterThanOrEqual(FILES_ASK_MAX_MS + 10_000);
    }
    expect(orderTimeoutMs("cloudnet.files.remove", {})).toBeGreaterThanOrEqual(FILES_REMOVE_MAX_MS + 10_000);
  });
});
