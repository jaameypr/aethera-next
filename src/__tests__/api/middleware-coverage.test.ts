import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "@/middleware";

// The middleware is the only place that refuses a write from another site's
// page. A route its matcher leaves out has no such check: only the runners'
// routes may be, which take no cookie.

const APP = path.resolve(__dirname, "../../app");

function files(dir: string, name: RegExp, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) files(at, name, out);
    else if (name.test(entry.name)) out.push(at);
  }
  return out;
}

/** A path that leads to the file: route groups left out, a value for each parameter. */
function urlOf(file: string): string {
  const parts = path
    .relative(APP, path.dirname(file))
    .split(path.sep)
    .filter((part) => part && !/^\(.*\)$/.test(part))
    .map((part) => (/^\[\.\.\..+\]$/.test(part) ? "a/b.txt" : /^\[.+\]$/.test(part) ? "x1" : part));
  return `/${parts.join("/")}`;
}

/** As Next decides it, from the matcher it builds of the config. */
const runsFor = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });

const routes = files(APP, /^route\.tsx?$/).map((file) => ({ url: urlOf(file), text: readFileSync(file, "utf8") }));
const writes = routes.filter(({ text }) => /\bexport\b[^;]*\b(POST|PUT|PATCH|DELETE)\b/.test(text));
const left = routes.filter(({ url }) => !runsFor(url));

describe("the middleware's matcher", () => {
  it("covers every route under /api/ but the runners' and the install script", () => {
    expect(writes.length).toBeGreaterThan(80);
    const outside = left.map(({ url }) => url).filter((url) => !url.startsWith("/api/runner/"));

    expect(outside).toEqual(["/api/nodes/install.sh"]);
  });

  it("leaves out only routes that take no session cookie", () => {
    expect(left.length).toBeGreaterThan(5);
    for (const { url, text } of left) {
      expect(text, url).not.toMatch(/withAuth|withPermission|getSession|requireSession|cookies|access_token/);
    }
    expect(writes.map(({ url }) => url)).not.toContain("/api/nodes/install.sh");
  });

  it("covers every page: a server action is posted to the page's own path", () => {
    const pages = files(APP, /^page\.tsx$/).map(urlOf);
    expect(pages.length).toBeGreaterThan(15);

    expect(pages.filter((url) => !runsFor(url))).toEqual([]);
  });
});
