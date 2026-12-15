import { describe, it, expect, beforeAll } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isNetworkPermission } from "@/lib/networks/permissions";

// Every network route checks its permission (#57). The modules Next would
// serve under src/app/api/networks are loaded, and each handler they export
// must be one that withNetwork made, with the permissions this table pins.
// And nothing else of the app reaches into @/lib/networks without being
// listed here: another way to a network is a decision, not an accident.

type Row = { permission: string; global?: string; duringMaintenance?: true };

/** A template is code the network's services run: reading one is for those who may change it. */
const TEMPLATES: Row = { permission: "network.templates" };
const FILES: Row = { permission: "network.files" };
const BACKUPS: Row = { permission: "network.backups" };
const VIEW_AND_NODES: Row = { permission: "network.view", global: "nodes.manage" };

const EXPECTED: Record<string, Record<string, Row>> = {
  "[key]/route.ts": {
    GET: { permission: "network.view" },
    PATCH: { permission: "network.settings" },
    DELETE: { permission: "network.settings" },
  },
  "[key]/deletion/route.ts": {
    GET: { permission: "network.settings" },
  },
  "[key]/cloudnet-update/route.ts": {
    POST: VIEW_AND_NODES,
  },
  "[key]/members/route.ts": {
    GET: { permission: "network.view" },
    POST: { permission: "network.members" },
  },
  "[key]/members/[userId]/route.ts": {
    PATCH: { permission: "network.members" },
    DELETE: { permission: "network.members" },
  },
  "[key]/user-search/route.ts": {
    GET: { permission: "network.members" },
  },
  "[key]/nodes/route.ts": {
    GET: { permission: "network.view" },
    POST: VIEW_AND_NODES,
  },
  "[key]/nodes/[nodeId]/revoke/route.ts": {
    POST: VIEW_AND_NODES,
  },
  "[key]/nodes/[nodeId]/update/route.ts": {
    POST: VIEW_AND_NODES,
  },
  "[key]/nodes/[nodeId]/ports/route.ts": {
    GET: VIEW_AND_NODES,
    POST: VIEW_AND_NODES,
    DELETE: VIEW_AND_NODES,
  },
  "[key]/local-route/route.ts": {
    GET: { permission: "network.view" },
    PUT: { permission: "network.settings", global: "nodes.manage" },
    DELETE: { permission: "network.settings", global: "nodes.manage" },
  },
  "[key]/players/route.ts": {
    GET: { permission: "network.view" },
  },
  "[key]/players/[playerId]/kick/route.ts": {
    POST: { permission: "network.players" },
  },
  "[key]/players/[playerId]/send/route.ts": {
    POST: { permission: "network.players" },
  },
  "[key]/console/route.ts": {
    POST: { permission: "network.node-console" },
  },
  "[key]/console/stream/route.ts": {
    GET: { permission: "network.node-console" },
  },
  "[key]/services/route.ts": {
    GET: { permission: "network.view" },
  },
  "[key]/services/[name]/route.ts": {
    GET: { permission: "network.view" },
  },
  "[key]/services/[name]/lifecycle/route.ts": {
    POST: { permission: "network.services" },
  },
  "[key]/services/[name]/command/route.ts": {
    POST: { permission: "network.console" },
  },
  "[key]/services/[name]/log/route.ts": {
    GET: { permission: "network.console" },
  },
  "[key]/services/[name]/stream/route.ts": {
    GET: { permission: "network.console" },
  },
  "[key]/state/route.ts": {
    GET: { permission: "network.view" },
  },
  "[key]/state/stream/route.ts": {
    GET: { permission: "network.view" },
  },
  "[key]/templates/route.ts": { GET: TEMPLATES, POST: TEMPLATES },
  "[key]/templates/transfer/route.ts": { GET: TEMPLATES },
  "[key]/templates/[storage]/[prefix]/[name]/route.ts": { DELETE: TEMPLATES },
  "[key]/templates/[storage]/[prefix]/[name]/copy/route.ts": { POST: TEMPLATES },
  "[key]/templates/[storage]/[prefix]/[name]/files/route.ts": { GET: TEMPLATES, PUT: TEMPLATES, POST: TEMPLATES, DELETE: TEMPLATES },
  "[key]/templates/[storage]/[prefix]/[name]/download/route.ts": { GET: TEMPLATES },
  "[key]/templates/[storage]/[prefix]/[name]/uploads/[uploadId]/route.ts": { GET: TEMPLATES, PUT: TEMPLATES, DELETE: TEMPLATES },
  "[key]/templates/[storage]/[prefix]/[name]/uploads/[uploadId]/finish/route.ts": { POST: TEMPLATES },
  "[key]/services/[name]/files/route.ts": { GET: FILES, PUT: FILES, POST: FILES, DELETE: FILES },
  "[key]/services/[name]/files/download/route.ts": { GET: FILES },
  "[key]/services/[name]/uploads/[uploadId]/route.ts": { GET: FILES, PUT: FILES, DELETE: FILES },
  "[key]/services/[name]/uploads/[uploadId]/finish/route.ts": { POST: FILES },
  "[key]/services/[name]/backups/route.ts": { POST: BACKUPS },
  "[key]/backups/route.ts": { GET: BACKUPS, PUT: { permission: "network.settings" } },
  "[key]/backups/[backupId]/route.ts": { DELETE: BACKUPS },
  "[key]/backups/[backupId]/restore/route.ts": { POST: BACKUPS },
  "[key]/backups/[backupId]/download/route.ts": { GET: BACKUPS },
  "[key]/cluster/route.ts": {
    GET: { permission: "network.view" },
    POST: VIEW_AND_NODES,
  },
  "[key]/nodes/[nodeId]/connect/route.ts": {
    POST: VIEW_AND_NODES,
  },
  "[key]/nodes/[nodeId]/endpoint/route.ts": {
    PUT: VIEW_AND_NODES,
  },
  "[key]/nodes/[nodeId]/removal/route.ts": {
    GET: VIEW_AND_NODES,
    POST: VIEW_AND_NODES,
  },
};

/** The one route without a network in its path: a user's own networks, and a new one. Its handlers, as written. */
const COLLECTION = "route.ts";
const COLLECTION_HANDLERS = ["export const GET = withAuth(", 'export const POST = withPermission("networks.create",'];

/** What a route file may export besides its handlers. */
const SETTINGS = ["dynamic"];

/**
 * Who else uses a network's code or its records, by file: the modules of
 * src/lib/networks, and "model" for the record. A page or an action under
 * here must ask requireNetworkPage or resolveNetworkAccess first.
 */
const IMPORTERS: Record<string, string[]> = {
  // The overview of every network: the page asks requirePermission("nodes.manage") first.
  "src/app/(app)/admin/nodes/page.tsx": ["network-state"],
  // The nav entry: whether the user has any network.
  "src/app/(app)/layout.tsx": ["network-access"],
  // The pages: each asks requireNetworkPage first, the list shows only the user's own (page-scan.test.ts).
  "src/app/(app)/networks/[key]/backups/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/console/page.tsx": ["network-nodes", "page-guard"],
  "src/app/(app)/networks/[key]/layout.tsx": ["page-guard", "tabs"],
  "src/app/(app)/networks/[key]/members/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/nodes/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/page.tsx": ["page-guard", "tabs"],
  "src/app/(app)/networks/[key]/services/[name]/console/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/services/[name]/logs/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/services/[name]/backups/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/services/[name]/files/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/services/[name]/layout.tsx": ["page-guard", "service-names"],
  "src/app/(app)/networks/[key]/services/[name]/page.tsx": ["page-guard", "service-names", "service-tabs"],
  "src/app/(app)/networks/[key]/services/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/players/page.tsx": ["page-guard"],
  "src/app/(app)/networks/[key]/settings/page.tsx": ["network-access", "page-guard"],
  "src/app/(app)/networks/[key]/templates/page.tsx": ["network-nodes", "page-guard"],
  "src/app/(app)/networks/page.tsx": ["network-access", "network-nodes"],
  // Names and texts only, in the browser.
  "src/components/networks/add-network-member-dialog.tsx": ["permissions"],
  "src/components/networks/first-steps-when-empty.tsx": ["first-steps", "network-state"],
  "src/components/networks/diagram/details.tsx": ["state-types", "tabs"],
  "src/components/networks/diagram/model.ts": ["state-facts", "state-types"],
  "src/components/networks/diagram/network-canvas.tsx": ["state-types"],
  "src/components/networks/diagram/network-diagram.tsx": ["first-steps", "state-types", "tabs"],
  "src/components/networks/diagram/network-list.tsx": ["state-types"],
  "src/components/networks/diagram/network-picture.ts": ["state-types"],
  "src/components/networks/diagram/texts.ts": ["state-types"],
  "src/components/networks/diagram/use-network-state.ts": ["state-types"],
  "src/components/networks/network-card.tsx": ["permissions"],
  "src/components/networks/network-console.tsx": ["console-dialogs", "console-text"],
  "src/components/networks/network-first-steps.tsx": ["first-steps", "tabs"],
  "src/components/networks/network-members-panel.tsx": ["permissions"],
  "src/components/networks/network-players-panel.tsx": ["state-types"],
  "src/components/networks/network-cluster-dialogs.tsx": ["cluster-types"],
  // What the owner's firewall on the panel's machine lets in, in words.
  "src/components/networks/panel-machine-note.tsx": ["cluster-types", "panel-machine-firewall"],
  "src/components/networks/network-cluster-status.tsx": ["cluster-types"],
  "src/components/networks/network-nodes-panel.tsx": ["cluster-types"],
  "src/components/networks/use-network-cluster.ts": ["cluster-types"],
  "src/components/networks/network-tabs.tsx": ["tabs"],
  "src/components/networks/network-wizard.tsx": ["keys"],
  "src/components/networks/services/service-actions.tsx": ["service-changes", "service-names", "service-types"],
  "src/components/networks/services/service-console.tsx": ["console-text", "service-names"],
  "src/components/networks/services/service-logs.tsx": ["service-names"],
  "src/components/networks/services/backup-dialogs.tsx": ["network-backup-types"],
  "src/components/networks/services/backup-rule-form.tsx": ["network-backup-types"],
  "src/components/networks/services/backups-list.tsx": ["network-backup-types", "service-names", "service-tabs"],
  "src/components/networks/services/network-backups.tsx": ["network-backup-types", "service-names", "service-types"],
  "src/components/networks/services/service-file-source.ts": ["service-names"],
  "src/components/networks/services/service-files.tsx": ["network-backup-types"],
  "src/components/networks/services/service-frame.tsx": ["permissions", "service-names", "service-tabs", "service-types"],
  "src/components/networks/services/service-parts.tsx": ["service-types", "state-types"],
  "src/components/networks/services/services-panel.tsx": ["service-names", "service-types"],
  // At the panel's start: a network's state is read when one of its nodes connects (nobody is told it here), its
  // updates go on, and changes of its cluster a restart ended are marked.
  "src/instrumentation.ts": ["cloudnet-update", "cluster-job", "cluster-shut-out", "network-state"],
  // The role names of the record, and the limits of its rule for backups.
  "src/lib/db/models/network.ts": ["keys", "network-backup-types", "permissions"],
  // How long a line is ever shown: how many lines of a service's log the install lets CloudNet keep.
  "src/lib/nodes/install-cloudnet.ts": ["console-text"],
  // The role names, to say a member's role in the audit log.
  "src/lib/utils/activity-format.ts": ["permissions"],
  // A CloudNet node joins a network by its id, and gives it its version; its token's maker must have an open account
  // and still have access. A revoked one takes its services and the hostname of its network (#64) with it, its backups
  // are settled, and the others of its network shut it out.
  "src/lib/nodes/node.service.ts": [
    "account",
    "backups-of-node",
    "cloudnet-version",
    "cluster-shut-out",
    "ids",
    "local-route.service",
    "model",
    "network-access",
    "service-records",
  ],
  // The hostname of the network on the panel's machine, for its router and beside the servers' names.
  "src/lib/nodes/local-node.ts": ["model"],
  // How long a line of a console is shown at most.
  "src/lib/nodes/install-cloudnet.ts": ["console-text"],
  "src/lib/routing/route-holds.ts": ["model"],
  // Names for the audit log, which only admin.system reads.
  "src/lib/services/audit.service.ts": ["model"],
  // Deleting an account: refused for an owner, and a member leaves.
  "src/lib/services/user.service.ts": ["account-removal", "ids"],
};

const SRC = join(process.cwd(), "src");
const ROOT = join(SRC, "app", "api", "networks");
const posix = (path: string) => path.split(sep).join("/");

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

const apiFiles = filesUnder(ROOT).map((f) => posix(relative(ROOT, f)));
const text = (path: string) => readFileSync(join(ROOT, path), "utf-8").replace(/\r\n/g, "\n");

describe("the network routes", () => {
  const modules: Record<string, Record<string, unknown>> = {};
  let networkRouteOf: typeof import("@/lib/networks/route").networkRouteOf;

  beforeAll(async () => {
    ({ networkRouteOf } = await import("@/lib/networks/route"));
    for (const path of apiFiles) {
      modules[path] = (await import(/* @vite-ignore */ pathToFileURL(join(ROOT, path)).href)) as Record<string, unknown>;
    }
  });

  it("are exactly the files of the table, all named route.ts", () => {
    // Next also serves route.tsx, .js and .jsx: none is here, and no helper either.
    expect([...apiFiles].sort()).toEqual([COLLECTION, ...Object.keys(EXPECTED)].sort());
  });

  it("export only handlers withNetwork made, each with its permissions and none during maintenance", () => {
    const found: Record<string, Record<string, unknown>> = {};
    for (const path of Object.keys(EXPECTED)) {
      found[path] = {};
      for (const [name, value] of Object.entries(modules[path])) {
        if (SETTINGS.includes(name)) continue;
        // A handler that is not withNetwork's is null here, and fails.
        found[path][name] = networkRouteOf(value);
      }
    }
    expect(found).toEqual(EXPECTED);
    for (const handlers of Object.values(found)) {
      for (const row of Object.values(handlers)) expect(isNetworkPermission((row as Row).permission)).toBe(true);
    }
  });

  it("have one list without a network in its path, with the wrappers and no others", () => {
    const source = text(COLLECTION);
    for (const handler of COLLECTION_HANDLERS) expect(source).toContain(`\n${handler}`);
    expect(Object.keys(modules[COLLECTION]).filter((n) => !SETTINGS.includes(n)).sort()).toEqual(["GET", "POST"]);
    expect(source).not.toContain("duringMaintenance");
  });

  it("take a node only through nodeOfNetwork, which binds it to the network in the path", () => {
    const withNode = apiFiles.filter((path) => path.includes("[nodeId]"));
    expect(withNode.length).toBeGreaterThan(0);
    for (const path of withNode) {
      const handlers = text(path)
        .split(/^(?=export const )/m)
        .filter((part) => /^export const [A-Z]+ = /.test(part));
      expect(handlers).toHaveLength(Object.keys(EXPECTED[path]).length);
      for (const handler of handlers) {
        const bound = handler.split("nodeOfNetwork(access, params.nodeId)").length - 1;
        expect({ path, bound }).toEqual({ path, bound: 1 });
        // The id of the path is used for nothing else.
        const code = handler.replace("{ key: string; nodeId: string }", "").replace(/\/\*\*[\s\S]*?\*\//g, "");
        expect({ path, uses: code.match(/\bnodeId\b/g) }).toEqual({ path, uses: ["nodeId"] });
      }
    }
  });

  it("reach the files and backups of a service only through servicePlace, and a backup only with the access to its network", () => {
    const handlersOf = (path: string) => text(path).split(/^(?=export const )/m).filter((part) => /^export const [A-Z]+ = /.test(part));
    const ofService = apiFiles.filter((path) => /^\[key\]\/services\/\[name\]\/(files|uploads|backups)\//.test(path));
    const ofBackup = apiFiles.filter((path) => path.startsWith("[key]/backups/[backupId]/"));
    expect([ofService.length, ofBackup.length]).toEqual([5, 3]);
    for (const path of ofService) {
      for (const handler of handlersOf(path)) {
        const bound = handler.split("servicePlace(access, params.name)").length - 1;
        expect({ path, bound, uses: handler.match(/params\.name\b/g)?.length }).toEqual({ path, bound: 1, uses: 1 });
      }
    }
    for (const path of ofBackup) {
      for (const handler of handlersOf(path)) {
        const uses = handler.match(/params\.backupId\b/g)?.length;
        expect({ path, uses, bound: handler.match(/\w+\(access, params\.backupId, session\.userId\)/g)?.length }).toEqual({ path, uses, bound: uses });
      }
    }
  });

  it("do not read the record past the access", () => {
    for (const path of apiFiles) expect({ path, model: /db\/models\/network["']/.test(text(path)) }).toEqual({ path, model: false });
  });
});

describe("the networks' code", () => {
  it("is used by the listed files only", () => {
    const modules = readdirSync(join(SRC, "lib", "networks")).map((name) => name.replace(/\.ts$/, ""));
    const used = new RegExp(`["'\`][^"'\`\\n]*\\bnetworks/(${modules.join("|")})["'\`]`, "g");
    const found: Record<string, string[]> = {};
    for (const file of filesUnder(SRC)) {
      const path = posix(relative(process.cwd(), file));
      if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
      if (/^src\/(__tests__|lib\/networks|app\/api\/networks)\//.test(path)) continue;
      const source = readFileSync(file, "utf-8");
      const names = new Set([...source.matchAll(used)].map((m) => m[1]));
      if (/["'`][^"'`\n]*(?:\bmodels|\.)\/network["'`]/.test(source)) names.add("model");
      if (names.size) found[path] = [...names].sort();
    }
    expect(found).toEqual(IMPORTERS);
  });
});
