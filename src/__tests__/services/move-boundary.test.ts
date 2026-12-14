import { describe, it, expect } from "vitest";
import path from "node:path";
import { readFileSync } from "node:fs";
import { importsOf, sourceFiles } from "../host/imports";

// The move code (src/lib/services/server-move/) is reached only through its
// entry, server-move.service. The entry's functions make the checks: who may
// move a server, confirm or go back, and the claim on a move's record before
// a mark is written. The parts behind it (drive, save, serverToHost, moves()
// and the rest) are exported for each other, not for the rest of the panel: a
// route that called one of them would move a server without those checks.
// This test reads every import of the panel's code and fails on one of a part
// of the move code from outside it. Tests may import the parts.

const REPO = path.resolve(__dirname, "..", "..", "..");
const SRC = path.join(REPO, "src");
const TESTS_DIR = path.join(SRC, "__tests__");
const SCRIPTS_DIR = path.join(REPO, "scripts");
const MOVE_DIR = path.join(SRC, "lib", "services", "server-move");
const ENTRY = path.join(SRC, "lib", "services", "server-move.service.ts");
const PARTS = "@/lib/services/server-move";

function relative(file: string): string {
  return path.relative(REPO, file).split(path.sep).join("/");
}

/** A relative specifier as the `@/` path it reaches; any other as it is. */
function normalise(specifier: string, file: string): string {
  if (specifier.startsWith(".")) {
    const target = path.relative(SRC, path.resolve(path.dirname(file), specifier));
    if (!target.startsWith("..") && !path.isAbsolute(target)) {
      return `@/${target.split(path.sep).join("/")}`;
    }
  }
  return specifier;
}

/** Whether a specifier names a part of the move code (its folder, or a file in it), not its entry. */
function isPart(specifier: string): boolean {
  return specifier === PARTS || specifier.startsWith(`${PARTS}/`);
}

/** The files that may import the parts: the move code itself, and its entry. */
function mayImportParts(file: string): boolean {
  return file === ENTRY || file.startsWith(MOVE_DIR + path.sep);
}

function problemsOf(source: string, file: string): string[] {
  if (mayImportParts(file)) return [];
  return importsOf(source)
    .map((specifier) => normalise(specifier, file))
    .filter(isPart)
    .map((specifier) => `${relative(file)} imports "${specifier}"; outside the move code, import @/lib/services/server-move.service`);
}

function problemsIn(file: string): string[] {
  return problemsOf(readFileSync(file, "utf-8"), file);
}

function panelFiles(): string[] {
  const ofTheApp = sourceFiles(SRC).filter((file) => !file.startsWith(TESTS_DIR + path.sep));
  return [...ofTheApp, ...sourceFiles(SCRIPTS_DIR)];
}

describe("the rules of the move code's boundary", () => {
  const outside = path.join(SRC, "lib", "services", "host-empty.service.ts");
  const route = path.join(SRC, "app", "api", "servers", "[id]", "move", "route.ts");
  const part = path.join(MOVE_DIR, "begin.ts");

  it("refuse a part of the move code to a file outside it, however it is imported", () => {
    for (const source of [
      'import { drive } from "@/lib/services/server-move/drive";',
      'import { drive } from "./server-move/drive";',
      'import { drive } from "./server-move/drive.ts";',
      'import type { RecordChange } from "@/lib/services/server-move/routing";',
      'export { save } from "./server-move/record";',
      'const { settleMoves } = await import("@/lib/services/server-move/settle");',
      'const state = require("./server-move/state");',
      ["import {", "  serverToHost,", '} from "@/lib/services/server-move/hosts";'].join("\n"),
      'import * as moves from "./server-move";',
    ]) {
      expect(problemsOf(source, outside), source).toHaveLength(1);
    }
    expect(problemsOf('import { drive } from "../../../../../lib/services/server-move/drive";', route)).toEqual([
      'src/app/api/servers/[id]/move/route.ts imports "@/lib/services/server-move/drive"; outside the move code, import @/lib/services/server-move.service',
    ]);
  });

  it("let the entry through, and the files whose names only begin the same", () => {
    for (const source of [
      'import { beginMove } from "@/lib/services/server-move.service";',
      'import { beginMove } from "./server-move.service";',
      'import { assertNotMoving } from "@/lib/services/server-move-gate";',
      'import { writesSettled } from "./server-move-gate";',
      'import type { MoveView } from "@/lib/moves/types";',
      '// import { drive } from "./server-move/drive";',
      '/* import { drive } from "@/lib/services/server-move/drive"; */',
    ]) {
      expect(problemsOf(source, outside), source).toEqual([]);
    }
  });

  it("let the move code import its own parts, and its entry re-export them", () => {
    expect(problemsOf('import { drive } from "./drive";', part)).toEqual([]);
    expect(problemsOf('import { save } from "@/lib/services/server-move/record";', part)).toEqual([]);
    expect(problemsOf('export { driveMove } from "./server-move/drive";', ENTRY)).toEqual([]);
  });
});

describe("the panel's code outside the move code", () => {
  const files = panelFiles();

  it("is there to be read, with the move code and its entry among it", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files).toContain(ENTRY);
    expect(files).toContain(path.join(SRC, "lib", "services", "host-empty.service.ts"));
    expect(files.filter((file) => file.startsWith(MOVE_DIR + path.sep)).length).toBeGreaterThan(10);
    expect(files.some((file) => file.startsWith(TESTS_DIR + path.sep))).toBe(false);
    // The reader sees the entry's re-exports of the parts: it would see another file's import too.
    const entryParts = importsOf(readFileSync(ENTRY, "utf-8")).map((s) => normalise(s, ENTRY)).filter(isPart);
    expect(entryParts.length).toBeGreaterThan(10);
  });

  it("reaches the move code only through its entry, server-move.service", () => {
    expect(files.flatMap(problemsIn)).toEqual([]);
  });
});
