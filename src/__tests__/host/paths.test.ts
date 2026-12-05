import { describe, it, expect } from "vitest";
import path from "node:path";
import {
  assertPlainName,
  assertServerRef,
  isInsideDir,
  isVisibleName,
  resolveInside,
} from "@/host/paths";
import { HostError } from "@/host/errors";

const ROOT = path.resolve("/srv/aethera/run/proj-mc");

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (err) {
    return err instanceof HostError ? err.code : `not a HostError: ${String(err)}`;
  }
  return undefined;
}

describe("a path inside a server's folder", () => {
  it("resolves below the folder", () => {
    expect(resolveInside(ROOT, "world/level.dat")).toBe(path.join(ROOT, "world", "level.dat"));
    expect(resolveInside(ROOT, ".")).toBe(ROOT);
    expect(resolveInside(ROOT, "")).toBe(ROOT);
    expect(resolveInside(ROOT, "a/../b.txt")).toBe(path.join(ROOT, "b.txt"));
  });

  it.each([
    ["..", "the folder above"],
    ["../proj-other/secret.txt", "a neighbour"],
    ["a/../../x", "a climb hidden behind a folder"],
    ["../proj-mc-old/x", "a neighbour whose name starts the same"],
    ["world/../../../etc/passwd", "a long climb"],
  ])("refuses %s (%s)", (relative) => {
    expect(codeOf(() => resolveInside(ROOT, relative))).toBe("OUTSIDE_SERVER_DIR");
  });

  it("refuses an absolute path, even one that points into the folder", () => {
    expect(codeOf(() => resolveInside(ROOT, path.join(ROOT, "world")))).toBe("OUTSIDE_SERVER_DIR");
    expect(codeOf(() => resolveInside(ROOT, "/etc/passwd"))).toBe("OUTSIDE_SERVER_DIR");
  });

  it("refuses a path with a NUL byte", () => {
    expect(codeOf(() => resolveInside(ROOT, "a\0b"))).toBe("OUTSIDE_SERVER_DIR");
  });

  it("refuses what is not a string", () => {
    expect(codeOf(() => resolveInside(ROOT, undefined as unknown as string))).toBe("OUTSIDE_SERVER_DIR");
    expect(codeOf(() => resolveInside(ROOT, 5 as unknown as string))).toBe("OUTSIDE_SERVER_DIR");
  });

  it("says so in the words the file manager has always used", () => {
    expect(() => resolveInside(ROOT, "../x")).toThrow(
      "Access denied: path is outside the server directory",
    );
  });
});

describe("isInsideDir", () => {
  it("compares whole path segments, not the beginning of the text", () => {
    expect(isInsideDir("/srv/smp", "/srv/smp")).toBe(true);
    expect(isInsideDir("/srv/smp", "/srv/smp/world")).toBe(true);
    expect(isInsideDir("/srv/smp", "/srv/smp-test")).toBe(false);
    expect(isInsideDir("/srv/smp", "/srv")).toBe(false);
    expect(isInsideDir("/srv/smp", "/srv/smp/../other")).toBe(false);
  });
});

describe("a name that must be one path segment", () => {
  it.each(["mod.jar", "My Mod 1.2.jar", "terralith.zip", "..hidden-not", "a..b"])(
    "accepts %s",
    (name) => {
      expect(assertPlainName(name)).toBe(name);
    },
  );

  it.each([
    "",
    ".",
    "..",
    "../x.jar",
    "a/b.jar",
    "a\\b.jar",
    "..\\..\\x",
    "x\0.jar",
    "/etc/passwd",
  ])("refuses %j", (name) => {
    expect(codeOf(() => assertPlainName(name))).toBe("INVALID_NAME");
  });

  it("refuses what is not a string", () => {
    expect(codeOf(() => assertPlainName(undefined))).toBe("INVALID_NAME");
    expect(codeOf(() => assertPlainName({ toString: () => "x" }))).toBe("INVALID_NAME");
  });
});

describe("the server a call names", () => {
  const ok = { id: "65f000000000000000000001", projectKey: "proj", identifier: "mc-1" };

  it("is accepted with plain parts", () => {
    expect(() => assertServerRef(ok)).not.toThrow();
  });

  it.each([
    [{ ...ok, projectKey: "../x" }],
    [{ ...ok, projectKey: "a/b" }],
    [{ ...ok, projectKey: "" }],
    [{ ...ok, identifier: ".." }],
    [{ ...ok, identifier: "a\\b" }],
    [{ ...ok, identifier: "" }],
    [{ ...ok, id: "../65f0" }],
    [{ ...ok, id: "" }],
    [{ ...ok, id: 5 }],
    // A folder whose name starts with a dot is no server's (a folder moved
    // aside is ".orphaned-…").
    [{ ...ok, projectKey: ".orphaned-proj" }],
    [{ ...ok, identifier: ".hidden" }],
    [null],
    ["proj-mc"],
  ])("is refused as %j", (ref) => {
    expect(codeOf(() => assertServerRef(ref))).toBe("INVALID_SERVER_REF");
  });
});

describe("a name that is shown", () => {
  it.each(["bukkit.yml", "My Plugin", "world_nether", "a.b.c", "Ünïcode"])("accepts %j", (name) => {
    expect(isVisibleName(name)).toBe(true);
  });

  it.each([
    "",
    ".",
    "..",
    ".hidden",
    "a/b",
    "a" + String.fromCharCode(92) + "b",
    "C:evil",
    "a*b",
    "a?b",
    'a"b',
    "a<b",
    "a>b",
    "a|b",
    "a" + String.fromCharCode(0) + "b",
    "a" + String.fromCharCode(10) + "b",
  ])("refuses %j", (name) => {
    expect(isVisibleName(name)).toBe(false);
  });

  it("refuses what is not a string", () => {
    expect(isVisibleName(undefined)).toBe(false);
    expect(isVisibleName(["world"])).toBe(false);
  });
});
