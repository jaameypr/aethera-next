import { describe, it, expect } from "vitest";
import path from "node:path";
import { readFileSync } from "node:fs";
import { importDetails, packageOf, sourceFiles } from "./imports";

// Outside the host code nothing calls the Docker client, and nothing reads or
// writes a directory of a machine: the panel asks a host (src/lib/hosts) for
// all of it. This test reads every import of the panel's code and fails on
// one that would let a file do that work itself.

const REPO = path.resolve(__dirname, "..", "..", "..");
const SRC = path.join(REPO, "src");
const HOST_DIR = path.join(SRC, "host");
const TESTS_DIR = path.join(SRC, "__tests__");
const SCRIPTS_DIR = path.join(REPO, "scripts");
/** The backup worker is host code: it is what packs and unpacks a server's folder. */
const HOST_SCRIPTS = new Set(["scripts/backup-worker.js"]);

/** The disk and other processes, however the module is spelled. */
const NODE_MODULES = new Set(["fs", "fs/promises", "child_process"]);
/** The Docker client. */
const DOCKER_PACKAGES = new Set(["@pruefertit/docker-orchestrator", "dockerode"]);
/**
 * Host code that does the work. What the panel may import of the host code
 * is what holds no work: its types, errors, path checks, rules and the
 * protocol it speaks with a runner. The runner and the backup worker are
 * programs of their own.
 */
const HOST_WORK = ["local", "runner", "worker", "cloudnet"];
/** The old import paths of host code. They load it just the same. */
const SHIMS = new Set([
  "@/lib/docker/orchestrator",
  "@/lib/docker/storage",
  "@/lib/docker/log-follow",
]);

/**
 * The files that may, each with the imports it may have and why. An entry
 * that is not used any more fails the test as well: this list is not to
 * outlive its reasons.
 */
const EXCEPTIONS: Record<string, { imports: string[]; why: string }> = {
  "src/lib/hosts/index.ts": {
    imports: ["@/lib/docker/orchestrator", "@/lib/docker/storage", "@/host/local"],
    why: "the one place that builds the local host and the panel's own store",
  },
  "src/lib/docker/orchestrator.ts": {
    imports: ["@/host/local/docker-client"],
    why: "keeps the old import path of the Docker client for the files below",
  },
  "src/lib/docker/storage.ts": {
    imports: ["@/host/local/storage"],
    why: "keeps the old import path of the directories for the files below",
  },
  "src/lib/docker/log-follow.ts": {
    imports: ["@/host/local/log-follow"],
    why: "keeps the old import path of the log follower, which an older test imports",
  },
  "src/lib/services/module-manager.service.ts": {
    imports: [
      "@/lib/docker/orchestrator",
      "@pruefertit/docker-orchestrator",
      "@/lib/docker/storage",
    ],
    why: "the panel's own modules are containers next to the panel, on its own machine: not servers on a host",
  },
  "src/lib/services/app-update.service.ts": {
    imports: ["@/lib/docker/orchestrator", "@pruefertit/docker-orchestrator"],
    why: "the panel updates its own container, on its own machine",
  },
  "scripts/build-cloudnet-runner.mjs": {
    imports: ["fs/promises"],
    why: "a build step the panel never loads: it writes the single executable's config next to the CloudNet runner's bundle",
  },
};

function relative(file: string): string {
  return path.relative(REPO, file).split(path.sep).join("/");
}

/** The spelling of a specifier that the rules are written in. */
function normalise(specifier: string, file: string): string {
  if (specifier.startsWith("node:")) return specifier.slice("node:".length);
  if (specifier.startsWith(".")) {
    const target = path.relative(SRC, path.resolve(path.dirname(file), specifier));
    if (!target.startsWith("..") && !path.isAbsolute(target)) {
      return `@/${target.split(path.sep).join("/")}`;
    }
  }
  return specifier;
}

/** Why a file outside the host code may not import this, or null if it may. */
function refusal(specifier: string): string | null {
  if (NODE_MODULES.has(specifier)) return "reads or writes the disk, or starts a process";
  if (DOCKER_PACKAGES.has(packageOf(specifier))) return "is the Docker client";
  if (SHIMS.has(specifier)) return "is host code under its old path";
  if (specifier === "@/host" || specifier === "@/host/index") {
    return "is all of the host code; import the part that is meant";
  }
  for (const part of HOST_WORK) {
    if (specifier === `@/host/${part}` || specifier.startsWith(`@/host/${part}/`)) {
      return "is the host code that does the work";
    }
  }
  return null;
}

interface Finding {
  file: string;
  specifier: string;
  reason: string;
}

/**
 * An import or require whose module is not written out as one plain text,
 * such as `import(name)` or `require("f" + "s")`: it cannot be read here, so
 * it cannot be let through.
 */
function computedImports(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const call = /(?<![.\w$])(?:import|require)\s*\((?!\s*["'][^"'\n]+["']\s*\))([^)]*)\)/g;
  return [...withoutComments.matchAll(call)].map((match) => match[1].trim());
}

function findingsOf(source: string, file: string): Finding[] {
  const named = importDetails(source)
    // `import type` is erased when compiled: nothing is loaded, nothing can be called.
    .filter((entry) => !entry.typeOnly)
    .map((entry) => normalise(entry.specifier, file))
    .flatMap((specifier) => {
      const reason = refusal(specifier);
      return reason ? [{ file: relative(file), specifier, reason }] : [];
    });
  const computed = computedImports(source).map((expression) => ({
    file: relative(file),
    specifier: expression,
    reason: "is not written out, so nobody can tell what it loads",
  }));
  return [...named, ...computed];
}

function findingsIn(file: string): Finding[] {
  return findingsOf(readFileSync(file, "utf-8"), file);
}

function panelFiles(): string[] {
  const ofTheApp = sourceFiles(SRC).filter(
    (file) => !file.startsWith(HOST_DIR + path.sep) && !file.startsWith(TESTS_DIR + path.sep),
  );
  const scripts = sourceFiles(SCRIPTS_DIR).filter((file) => !HOST_SCRIPTS.has(relative(file)));
  return [...ofTheApp, ...scripts];
}

describe("the rules of the panel's boundary", () => {
  const file = path.join(SRC, "lib", "services", "example.ts");
  const found = (source: string) => findingsOf(source, file).map((finding) => finding.specifier);

  it("know the disk, processes and the Docker client under every spelling", () => {
    for (const specifier of [
      "fs",
      "node:fs",
      "fs/promises",
      "node:fs/promises",
      "child_process",
      "node:child_process",
      "@pruefertit/docker-orchestrator",
      "@pruefertit/docker-orchestrator/dist/x",
      "dockerode",
      "@/lib/docker/orchestrator",
      "@/lib/docker/storage",
      "@/host",
      "@/host/local",
      "@/host/local/files",
      "../../host/local/files",
      "../docker/storage",
    ]) {
      expect(refusal(normalise(specifier, file)), specifier).not.toBeNull();
    }
  });

  it("leave alone what holds no work", () => {
    for (const specifier of [
      "node:path",
      "node:crypto",
      "node:util",
      "node:stream",
      "mongoose",
      "@/host/types",
      "@/host/errors",
      "@/host/paths",
      "@/host/container-spec",
      "@/host/rules/crash",
      "@/lib/hosts",
      "@/lib/docker/helpers",
      "../hosts",
    ]) {
      expect(refusal(normalise(specifier, file)), specifier).toBeNull();
    }
  });

  it("find the import in a file, however it is written", () => {
    expect(found('import { readFile } from "node:fs/promises";')).toEqual(["fs/promises"]);
    expect(found('import fs from "fs";')).toEqual(["fs"]);
    expect(found('import * as docker from "dockerode";')).toEqual(["dockerode"]);
    expect(found('export { getDataDir } from "../docker/storage";')).toEqual([
      "@/lib/docker/storage",
    ]);
    expect(found('const { spawn } = await import("node:child_process");')).toEqual([
      "child_process",
    ]);
    expect(found('const fs = require("fs");')).toEqual(["fs"]);
    expect(found(['import {', "  createLocalHost,", '} from "@/host/local";'].join("\n"))).toEqual([
      "@/host/local",
    ]);
  });

  it("let a type through, and nothing that is said in a comment", () => {
    expect(
      found('import type { ContainerConfig } from "@pruefertit/docker-orchestrator";'),
    ).toEqual([]);
    expect(found('// import fs from "fs";')).toEqual([]);
    expect(found('/* import fs from "fs"; */')).toEqual([]);
    expect(found('import path from "node:path";')).toEqual([]);
    expect(found('const all = await importBackup("fs");')).toEqual([]);
    expect(found(["await import(", '  "@/lib/services/x.service"', ");"].join("\n"))).toEqual([]);
  });

  it("refuse an import that is not written out", () => {
    expect(found("const fs = await import(name);")).toEqual(["name"]);
    expect(found('const fs = require("f" + "s");')).toEqual(['"f" + "s"']);
    expect(found("const fs = require(`fs`);")).toEqual(["`fs`"]);
    expect(found("const fs = require(moduleName);")).toEqual(["moduleName"]);
  });
});

describe("the panel's code outside the host code", () => {
  const files = panelFiles();
  const findings = files.flatMap(findingsIn);

  it("is there to be read", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files.some((f) => relative(f) === "src/lib/services/server.service.ts")).toBe(true);
    expect(files.some((f) => relative(f).startsWith("src/app/api/"))).toBe(true);
    expect(files.some((f) => relative(f) === "scripts/seed.ts")).toBe(true);
    expect(files.some((f) => relative(f).startsWith("src/host/"))).toBe(false);
    expect(files.some((f) => relative(f).startsWith("src/__tests__/"))).toBe(false);
    expect(files.some((f) => relative(f) === "scripts/backup-worker.js")).toBe(false);
  });

  it("does not touch Docker or the disk itself: it asks a host", () => {
    const problems = findings
      .filter((found) => !EXCEPTIONS[found.file]?.imports.includes(found.specifier))
      .map((found) => `${found.file} imports "${found.specifier}", which ${found.reason}`);

    expect(problems).toEqual([]);
  });

  it("has no exception that is not needed any more", () => {
    const unused = Object.entries(EXCEPTIONS).flatMap(([file, exception]) =>
      exception.imports
        .filter((specifier) => !findings.some((f) => f.file === file && f.specifier === specifier))
        .map((specifier) => `${file} no longer imports "${specifier}"`),
    );

    expect(unused).toEqual([]);
  });

  it("gives every exception its reason", () => {
    for (const [file, exception] of Object.entries(EXCEPTIONS)) {
      expect(exception.why.length, file).toBeGreaterThan(20);
    }
  });
});
