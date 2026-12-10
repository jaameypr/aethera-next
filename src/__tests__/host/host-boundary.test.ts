import { describe, it, expect } from "vitest";
import path from "node:path";
import { readFileSync } from "node:fs";
import { importsOf, packageOf, sourceFiles } from "./imports";

// Host code is what a node's runner is built from. It must stand on its own:
// no Next.js, no database, nothing of the panel. This test reads every import
// of the host code and fails on one that reaches outside.

const REPO = path.resolve(__dirname, "..", "..", "..");
const HOST_DIR = path.join(REPO, "src", "host");
/** Host code that is not in the host directory: a plain script, started as a process of its own. */
const WORKER_SCRIPT = path.join(REPO, "scripts", "backup-worker.js");

/** Packages host code may use. Each one ends up in the runner. */
const ALLOWED_PACKAGES = new Set([
  "@pruefertit/docker-orchestrator",
  "archiver",
  "tar-stream",
  "yauzl",
  "yaml",
]);

/**
 * What the script that starts the backup worker loads: the worker built into
 * one file next to it (in the image), or the worker's source in the host
 * code (in a checkout, through tsx).
 */
const WORKER_SCRIPT_LOADS = new Set([
  "./backup-worker.bundle.cjs",
  "../src/host/worker/backup-worker.ts",
  "tsx/cjs",
]);

function allowed(specifier: string, file: string): boolean {
  if (specifier.startsWith("node:")) return true;
  if (file === WORKER_SCRIPT) return WORKER_SCRIPT_LOADS.has(specifier);
  if (specifier.startsWith(".")) {
    const inside = path.relative(HOST_DIR, path.resolve(path.dirname(file), specifier));
    return !inside.startsWith("..") && !path.isAbsolute(inside);
  }
  return ALLOWED_PACKAGES.has(packageOf(specifier));
}

function problemsIn(file: string): string[] {
  const where = path.relative(REPO, file).split(path.sep).join("/");
  return importsOf(readFileSync(file, "utf-8"))
    .filter((specifier) => !allowed(specifier, file))
    .map((specifier) => `${where} imports "${specifier}", which host code may not use`);
}

describe("the import reader of the boundary tests", () => {
  it("finds static, side-effect, dynamic and require imports, and skips comments", () => {
    const source = [
      'import a from "one";',
      'import "two";',
      'export { b } from "./three";',
      'const c = await import("four");',
      "const d = require('five');",
      '// import x from "commented-out";',
      '/* require("also-commented") */',
      'import type { T } from "six";',
      "import {",
      "  many,",
      '} from "seven";',
      "const text = type === 'backup:import' ? 'a' : 'b';",
    ].join("\n");

    expect(importsOf(source).sort()).toEqual([
      "./three",
      "five",
      "four",
      "one",
      "seven",
      "six",
      "two",
    ]);
  });

  it("names the package of an import", () => {
    expect(packageOf("next/server")).toBe("next");
    expect(packageOf("@pruefertit/docker-orchestrator")).toBe("@pruefertit/docker-orchestrator");
    expect(packageOf("@scope/pkg/deep/file")).toBe("@scope/pkg");
  });
});

describe("host code", () => {
  const files = [...sourceFiles(HOST_DIR), WORKER_SCRIPT];

  it("exists", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it("imports only itself, Node's own modules and the packages a runner ships with", () => {
    expect(files.flatMap(problemsIn)).toEqual([]);
  });

  it.each([
    "next",
    "next/server",
    "server-only",
    "mongoose",
    "react",
    "@/lib/db/models/server",
    "@/lib/services/server.service",
    "fs",
    "../lib/db/connection",
  ])("may not import %s", (specifier) => {
    expect(allowed(specifier, path.join(HOST_DIR, "index.ts"))).toBe(false);
  });

  it("has the backup worker among its files, which knows no database", () => {
    const imports = importsOf(readFileSync(WORKER_SCRIPT, "utf-8"));
    const worker = path.join(HOST_DIR, "worker", "backup-worker.ts");

    // The script only starts the worker; the worker is host code itself.
    expect(imports).toContain("../src/host/worker/backup-worker.ts");
    expect(files).toContain(worker);
    expect(importsOf(readFileSync(worker, "utf-8"))).not.toContain("mongoose");
    expect(allowed("mongoose", WORKER_SCRIPT)).toBe(false);
    expect(allowed("tar-stream", WORKER_SCRIPT)).toBe(false);
    expect(allowed("../src/host/paths", WORKER_SCRIPT)).toBe(false);
    expect(allowed("node:fs/promises", WORKER_SCRIPT)).toBe(true);
  });

  it.each(["node:fs", "./types", "./local/files", "archiver", "@pruefertit/docker-orchestrator"])(
    "may import %s",
    (specifier) => {
      expect(allowed(specifier, path.join(HOST_DIR, "index.ts"))).toBe(true);
    },
  );
});
