import { describe, it, expect } from "vitest";
import {
  bulkDownloadMax,
  isTemplatePart,
  parseBulkDownload,
  parseBulkUpload,
  parseRestCall,
  TEMPLATE_DOWNLOAD_MAX_BYTES,
  TEMPLATE_FILE_PATH_MAX,
  TEMPLATE_LIST_MAX_BYTES,
  TEMPLATE_UPLOAD_MAX_BYTES,
  templateFileProblem,
  templatePath,
} from "@/host/protocol/cloudnet";

// CloudNet resolves a template's name and the path in it as they are: `..`
// and an absolute path would leave the template. The forms here, checked by
// the panel and again by the runner, are the only thing in the way.

const T = "/api/v3/template/local/Lobby/default";
const transfer = "t".repeat(22);

const BAD_PATHS: [string, unknown][] = [
  ["nothing", ""],
  ["absolute", "/etc/passwd"],
  ["..", ".."],
  ["up and out", "../../config.json"],
  ["up in the middle", "plugins/../../x"],
  ["up at the end", "plugins/.."],
  [".", "."],
  [". in the middle", "plugins/./x"],
  ["an empty part", "plugins//x"],
  ["a slash at the end", "plugins/"],
  ["a backslash", "plugins\\x"],
  ["up with backslashes", "..\\..\\x"],
  ["a drive", "C:\\x"],
  ["NUL", "a\u0000b"],
  ["a line end", "a\nb"],
  ["an escape", "a\u001bb"],
  ["a direction mark", "a‮b"],
  ["a line separator", "a\u2028b"],
  ["a paragraph separator", "a\u2029b"],
  ["a lone surrogate", "a\ud800b"],
  ["a name over 255 bytes", "ä".repeat(128)],
  ["a path too long", "a/".repeat(TEMPLATE_FILE_PATH_MAX / 2) + "a"],
  ["no text", 1],
  ["a list", ["a"]],
];

describe("a path in a template", () => {
  it.each(BAD_PATHS)("is refused: %s", (_what, path) => {
    expect(templateFileProblem(path)).not.toBeNull();
    // And in every call that carries one.
    const query = { path } as Record<string, string>;
    for (const call of [
      { method: "POST", path: `${T}/directory/create` },
      { method: "GET", path: `${T}/file/exists` },
      { method: "DELETE", path: `${T}/file` },
    ]) {
      expect(() => parseRestCall({ ...call, query }), `${call.method} ${call.path}`).toThrow();
    }
    expect(() => parseBulkUpload({ path: `${T}/file/create`, query, transfer, size: 1 })).toThrow();
    expect(() => parseBulkDownload({ path: `${T}/file/download`, query, transfer })).toThrow();
  });

  it.each(["server.properties", "plugins/Über uns/config.yml", ".hidden", "a/..b/c..d", "world/%2e%2e/x", "ä".repeat(127)])("is taken: %s", (path) => {
    expect(templateFileProblem(path)).toBeNull();
    expect(parseRestCall({ method: "DELETE", path: `${T}/file`, query: { path } }).query).toEqual({ path });
  });
});

describe("a template's name", () => {
  it.each(["", ".", "..", ".x", "~x", "a/b", "a\\b", "a b", "ä", "a%2Fb", "a?b", "a#b", "a\n", "x".repeat(65), 1, null])("is refused: %j", (part) => {
    expect(isTemplatePart(part)).toBe(false);
    for (const ref of [
      { storage: part, prefix: "a", name: "b" },
      { storage: "a", prefix: part, name: "b" },
      { storage: "a", prefix: "b", name: part },
    ]) {
      expect(() => templatePath(ref as never)).toThrow();
    }
    if (typeof part === "string") expect(() => parseRestCall({ method: "DELETE", path: `/api/v3/template/local/Lobby/${part}`, query: {} })).toThrow();
  });

  it("makes the path of its endpoints", () => {
    expect(templatePath({ storage: "local", prefix: "Lobby", name: "default" })).toBe(T);
    expect(templatePath({ storage: "local", prefix: "Lobby-1_a.b~c", name: "default" }, "file/info")).toBe(
      "/api/v3/template/local/Lobby-1_a.b~c/default/file/info",
    );
  });
});

describe("the relay's template calls", () => {
  it("take exactly their query, and no body", () => {
    const calls = [
      ["POST", `${T}/create`, {}],
      ["DELETE", T, {}],
      ["GET", `${T}/exists`, {}],
      ["POST", `${T}/directory/create`, { path: "plugins" }],
      ["GET", `${T}/file/exists`, { path: "plugins" }],
      ["DELETE", `${T}/file`, { path: "plugins/x.jar" }],
    ] as const;
    for (const [method, path, query] of calls) {
      expect(parseRestCall({ method, path, query }), path).toEqual({ method, path, query });
      expect(() => parseRestCall({ method, path, query: { ...query, more: "1" } }), path).toThrow();
      if ("path" in query) expect(() => parseRestCall({ method, path, query: {} }), path).toThrow();
      if (method !== "GET") expect(() => parseRestCall({ method, path, query, body: {} }), path).toThrow();
    }
  });

  it.each([
    ["GET", `${T}/download`], ["POST", `${T}/deploy`], ["POST", `${T}/file/create`], ["POST", `${T}/file/append`],
    ["GET", `${T}/file/download`], ["GET", `${T}/directory/list`], ["GET", T], ["PUT", T], ["DELETE", `${T}/directory`],
    ["DELETE", "/api/v3/template/local/Lobby"], ["DELETE", "/api/v3/template/local"], ["DELETE", "/api/v3/templateStorage/local"],
  ])("do not include %s %s", (method, path) => {
    expect(() => parseRestCall({ method, path, query: { path: "x" } })).toThrow(expect.objectContaining({ code: "PATH_REFUSED" }));
  });
});

describe("what goes as bytes", () => {
  it("is one way up: a file", () => {
    const call = { path: `${T}/file/create`, query: { path: "plugins/x.jar" }, transfer, size: 0 };
    expect(parseBulkUpload(call)).toEqual(call);
    // deploy unpacks a zip whole in CloudNet's memory, and says 204 whatever came of it.
    for (const rest of ["file/append", "deploy", "create", "directory/create", "file/download", "file/create/x"]) {
      expect(() => parseBulkUpload({ ...call, path: `${T}/${rest}` }), rest).toThrow(expect.objectContaining({ code: "PATH_REFUSED" }));
    }
    for (const path of ["/api/v3/module/x/load", "/api/v3/node/config", "/api/v3/serviceVersion/load", "/api/v3/template/../user", 1, null]) {
      expect(() => parseBulkUpload({ ...call, path }), String(path)).toThrow();
    }
  });

  it("has a size within the limit", () => {
    const call = { path: `${T}/file/create`, query: { path: "x" }, transfer };
    expect(parseBulkUpload({ ...call, size: TEMPLATE_UPLOAD_MAX_BYTES }).size).toBe(TEMPLATE_UPLOAD_MAX_BYTES);
    expect(() => parseBulkUpload({ ...call, size: TEMPLATE_UPLOAD_MAX_BYTES + 1 })).toThrow(expect.objectContaining({ code: "TOO_LARGE" }));
    for (const size of [-1, 1.5, "1", undefined, Number.NaN]) expect(() => parseBulkUpload({ ...call, size }), String(size)).toThrow();
  });

  it("is three ways down: a file, a zip, the list of all files", () => {
    for (const [rest, query] of [
      ["file/download", { path: "server.properties" }],
      ["download", {}],
      ["directory/list", { deep: "true" }],
    ] as const) {
      const call = { path: `${T}/${rest}`, query, transfer };
      expect(parseBulkDownload(call), rest).toEqual(call);
      expect(() => parseBulkDownload({ ...call, query: { ...query, directory: ".." } }), rest).toThrow();
    }
    expect(() => parseBulkDownload({ path: `${T}/directory/list`, query: { deep: "false" }, transfer })).toThrow();
    for (const path of ["/api/v3/node/config", "/api/v3/auth", `${T}/file/info`, `${T}/file/create`, "/api/v3/database/x/keys"]) {
      expect(() => parseBulkDownload({ path, query: {}, transfer }), path).toThrow(expect.objectContaining({ code: "PATH_REFUSED" }));
    }
  });

  it("names its transfer, and carries nothing else", () => {
    const call = { path: `${T}/download`, query: {}, transfer };
    for (const bad of ["", "x", `${transfer}x`, "/".repeat(22), 1, undefined]) expect(() => parseBulkDownload({ ...call, transfer: bad }), String(bad)).toThrow();
    expect(() => parseBulkDownload({ ...call, headers: {} })).toThrow();
    expect(() => parseBulkDownload(null)).toThrow();
  });

  it("is bounded: the list less than a file or a zip", () => {
    expect(bulkDownloadMax(`${T}/directory/list`)).toBe(TEMPLATE_LIST_MAX_BYTES);
    expect(bulkDownloadMax(`${T}/download`)).toBe(TEMPLATE_DOWNLOAD_MAX_BYTES);
    expect(bulkDownloadMax(`${T}/file/download`)).toBe(TEMPLATE_DOWNLOAD_MAX_BYTES);
    // A template may itself be called "list".
    expect(bulkDownloadMax("/api/v3/template/local/directory/list/download")).toBe(TEMPLATE_DOWNLOAD_MAX_BYTES);
  });
});
