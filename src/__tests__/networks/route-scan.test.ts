import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

// Every network route checks its permission (#57). Each handler under
// src/app/api/networks is wrapped, and this table pins which wrapper, which
// network permission and which global permission each one has. A route that
// is not in the table, or a handler that is not wrapped, fails here.

type Row = { wrap: "withNetwork" | "withPermission" | "withAuth"; perm?: string; global?: string };

const EXPECTED: Record<string, Record<string, Row>> = {
  "route.ts": {
    GET: { wrap: "withAuth" },
    POST: { wrap: "withPermission", perm: "networks.create" },
  },
  "[key]/route.ts": {
    GET: { wrap: "withNetwork", perm: "network.view" },
    PATCH: { wrap: "withNetwork", perm: "network.settings" },
  },
  "[key]/members/route.ts": {
    GET: { wrap: "withNetwork", perm: "network.view" },
    POST: { wrap: "withNetwork", perm: "network.members" },
  },
  "[key]/members/[userId]/route.ts": {
    PATCH: { wrap: "withNetwork", perm: "network.members" },
    DELETE: { wrap: "withNetwork", perm: "network.members" },
  },
  "[key]/nodes/route.ts": {
    GET: { wrap: "withNetwork", perm: "network.view" },
    POST: { wrap: "withNetwork", perm: "network.view", global: "nodes.manage" },
  },
  "[key]/nodes/[nodeId]/revoke/route.ts": {
    POST: { wrap: "withNetwork", perm: "network.view", global: "nodes.manage" },
  },
  "[key]/nodes/[nodeId]/ports/route.ts": {
    GET: { wrap: "withNetwork", perm: "network.view", global: "nodes.manage" },
    POST: { wrap: "withNetwork", perm: "network.view", global: "nodes.manage" },
    DELETE: { wrap: "withNetwork", perm: "network.view", global: "nodes.manage" },
  },
  "[key]/console/route.ts": {
    POST: { wrap: "withNetwork", perm: "network.node-console" },
  },
  "[key]/console/stream/route.ts": {
    GET: { wrap: "withNetwork", perm: "network.node-console" },
  },
};

const ROOT = join(process.cwd(), "src", "app", "api", "networks");

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routeFiles(path);
    return name === "route.ts" ? [path] : [];
  });
}

const HANDLER =
  /^export const (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) = (withNetwork|withPermission|withAuth)(?:<[^>]*>)?\(\s*(?:"([^"]+)")?/;

/** What each handler of a route file is wrapped in, and every export that is not a wrapped handler. */
function scan(text: string): { found: Record<string, Row>; stray: string[] } {
  const found: Record<string, Row> = {};
  const stray: string[] = [];
  // Each export runs to the next one.
  const parts = text.split(/^(?=export\b)/m).filter((p) => p.startsWith("export"));
  for (const part of parts) {
    const firstLine = part.split("\n")[0];
    if (/^export const (dynamic|runtime) = /.test(firstLine)) continue;
    const m = HANDLER.exec(part);
    if (!m) {
      stray.push(firstLine.trim());
      continue;
    }
    const [, method, wrap, perm] = m;
    const row: Row = { wrap: wrap as Row["wrap"] };
    if (wrap !== "withAuth") row.perm = perm;
    const global = /\bglobal:\s*"([^"]+)"/.exec(part);
    if (global) row.global = global[1];
    found[method] = row;
  }
  return { found, stray };
}

describe("the network routes", () => {
  const files = routeFiles(ROOT);
  const byPath = Object.fromEntries(files.map((f) => [relative(ROOT, f).split(sep).join("/"), readFileSync(f, "utf-8")]));

  it("are exactly the routes of the table, each handler wrapped with its permission", () => {
    const found: Record<string, Record<string, Row>> = {};
    for (const [path, text] of Object.entries(byPath)) found[path] = scan(text).found;
    expect(Object.keys(found).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(found).toEqual(EXPECTED);
  });

  it("export nothing else: no plain function, no async arrow, no re-export", () => {
    for (const [path, text] of Object.entries(byPath)) {
      expect({ path, stray: scan(text).stray }).toEqual({ path, stray: [] });
      expect(text).not.toMatch(/export\s+async\s+function/);
      expect(text).not.toMatch(/export\s+(const|let|var)\s+\w+\s*=\s*async/);
      expect(text).not.toMatch(/export\s+default/);
      expect(text).not.toMatch(/export\s*\{/);
    }
  });

  it("check a network permission, never a wildcard, in every withNetwork", () => {
    for (const rows of Object.values(EXPECTED)) {
      for (const row of Object.values(rows)) {
        if (row.wrap === "withNetwork") expect(row.perm).toMatch(/^network\.[a-z-]+$/);
      }
    }
  });
});
