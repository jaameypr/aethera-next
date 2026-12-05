import path from "node:path";
import { readdirSync, statSync } from "node:fs";

/** Every source file below `dir`. */
export function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|js|cjs|mjs)$/.test(name) ? [full] : [];
  });
}

/** One import of a source file. */
export interface ImportOf {
  specifier: string;
  /** `import type …` / `export type …`: erased when compiled, nothing is loaded. */
  typeOnly: boolean;
}

/** Every module a file names in an import, export-from, dynamic import or require. */
export function importDetails(source: string): ImportOf[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

  const found: ImportOf[] = [];

  // import … from "x" / export … from "x", possibly over several lines.
  const fromPattern = /^[ \t]*(import|export)\b([^;'"]*?)\bfrom\s+["']([^"'\n]+)["']/gm;
  for (const match of withoutComments.matchAll(fromPattern)) {
    found.push({ specifier: match[3], typeOnly: /^\s+type\b/.test(match[2]) });
  }
  // import "x"
  for (const match of withoutComments.matchAll(/^[ \t]*import\s+["']([^"'\n]+)["']/gm)) {
    found.push({ specifier: match[1], typeOnly: false });
  }
  // import("x") and require("x")
  for (const match of withoutComments.matchAll(
    /\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  )) {
    found.push({ specifier: match[1], typeOnly: false });
  }
  return found;
}

export function importsOf(source: string): string[] {
  return importDetails(source).map((entry) => entry.specifier);
}

/** "next/server" → "next", "@scope/pkg/file" → "@scope/pkg". */
export function packageOf(specifier: string): string {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}
