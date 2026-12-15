import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Every page under /networks/[key] asks requireNetworkPage for its own
// permission first; the other network pages check what they need; and no
// network page or component puts text in as HTML.

const ROOT = path.resolve(__dirname, "../..");
const PAGES = path.join(ROOT, "app/(app)/networks");

/** Every file under `dir` (relative paths with forward slashes) that `keep` accepts. */
function files(dir: string, keep: (name: string) => boolean, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full, keep, base);
    return keep(name) ? [path.relative(base, full).split(path.sep).join("/")] : [];
  });
}

const EXPECTED: Record<string, string> = {
  "layout.tsx": "network.view",
  "page.tsx": "network.view",
  "console/page.tsx": "network.node-console",
  "services/page.tsx": "network.view",
  "services/[name]/layout.tsx": "network.view",
  "services/[name]/page.tsx": "network.view",
  "templates/page.tsx": "network.templates",
  "services/[name]/console/page.tsx": "network.console",
  "services/[name]/logs/page.tsx": "network.console",
  "services/[name]/files/page.tsx": "network.files",
  "services/[name]/backups/page.tsx": "network.backups",
  "backups/page.tsx": "network.backups",
  "nodes/page.tsx": "network.view",
  "players/page.tsx": "network.view",
  "members/page.tsx": "network.view",
  "settings/page.tsx": "network.settings",
};

describe("the pages of a network", () => {
  const dir = path.join(PAGES, "[key]");
  const found = files(dir, (n) => n === "page.tsx" || n === "layout.tsx");

  it("are exactly the ones the table lists", () => {
    expect(found.sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it("each ask requireNetworkPage for the permission of the table", () => {
    const asked: Record<string, string | null> = {};
    for (const file of found) {
      const src = readFileSync(path.join(dir, file), "utf-8");
      asked[file] = /requireNetworkPage\(\s*\w+\s*,\s*"([^"]+)"\)/.exec(src)?.[1] ?? null;
    }
    expect(asked).toEqual(EXPECTED);
  });

  it("the layout asks before it draws anything", () => {
    const src = readFileSync(path.join(dir, "layout.tsx"), "utf-8");
    expect(src.indexOf("await requireNetworkPage(")).toBeGreaterThan(-1);
    expect(src.indexOf("await requireNetworkPage(")).toBeLessThan(src.indexOf("return ("));
  });
});

describe("the other network pages", () => {
  it("the wizard's page needs networks.create", () => {
    expect(readFileSync(path.join(PAGES, "new/page.tsx"), "utf-8")).toContain('await requirePermission("networks.create")');
  });

  it("the list needs a session", () => {
    expect(readFileSync(path.join(PAGES, "page.tsx"), "utf-8")).toContain("await requireSession()");
  });
});

describe("network text", () => {
  it("is never put in as HTML", () => {
    const all = [
      ...files(PAGES, (n) => n.endsWith(".tsx")).map((f) => path.join(PAGES, f)),
      ...files(path.join(ROOT, "components/networks"), (n) => n.endsWith(".tsx") || n.endsWith(".ts")).map((f) =>
        path.join(ROOT, "components/networks", f),
      ),
    ];
    expect(all.length).toBeGreaterThan(5);
    for (const file of all) expect(readFileSync(file, "utf-8"), file).not.toContain("dangerouslySetInnerHTML");
  });
});
