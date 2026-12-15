import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { hardeningStartLog } from "@/host/rules/hardening";

// Server hardening (AETHERA_SERVER_HARDENING) as a program says it at its
// start: the panel for its own machine, a node's runner for its node. One
// line with the setting in effect and the value it was read from; a warning
// when the value is not a word it knows (taken as on) or not there at all
// (off).

// The runner's start, without a panel to talk to and without its sweeps (see leftover-probes-start).
vi.mock("@/host/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/local")>()),
  createLocalHost: () => ({
    ports: { removeLeftovers: async () => 0, check: async () => ({ status: "free" }) },
    routing: { start: async () => {} },
  }),
}));
vi.mock("@/host/guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/guard")>()),
  guardHost: (host: unknown) => host,
}));
vi.mock("@/host/runner/runner", () => ({ runRunner: async () => {} }));
vi.mock("@/host/runner/sweep", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/runner/sweep")>()),
  keepBackupFolderClean: () => {},
}));

// The panel's start, without what it does besides (see move-boot).
vi.mock("@/lib/db/seed", () => ({ seed: async () => {} }));
vi.mock("@/lib/services/maintenance", () => ({ loadMaintenance: async () => {} }));
vi.mock("@/lib/services/panel-move.service", () => ({
  forgetOldContainers: async () => false,
  remakeModules: async () => {},
  startPanelMoveAnnouncer: () => {},
}));
vi.mock("@/lib/workers/backup-runner", () => ({ resetStuckJobs: async () => {} }));
vi.mock("@/lib/services/backup.service", () => ({ reportBackupsOutsideFolder: async () => {} }));
vi.mock("@/lib/services/staged-uploads", () => ({ scheduleStagedUploadSweep: () => {} }));
vi.mock("@/lib/services/ended-jobs", () => ({ scheduleEndedJobSweep: () => {} }));
vi.mock("@/lib/services/server-folders.service", () => ({
  reportSharedServerFolders: async () => {},
  assignFolderKeys: async () => {},
}));
vi.mock("@/lib/docker/event-listener", () => ({ startEventListener: async () => {} }));
vi.mock("@/lib/services/scheduled-restart.service", () => ({ armScheduledRestarts: async () => {} }));
vi.mock("@/lib/docker/boot-start", () => ({ startServersAfterHostBoot: async () => {} }));
vi.mock("@/lib/services/app-version.service", () => ({
  getUpdateStatus: async () => ({ updateAvailable: false, current: "test", latest: "test", channel: "stable" }),
}));
vi.mock("@/lib/services/host-empty.service", () => ({ settleRuns: async () => {} }));
vi.mock("@/lib/services/server-move.service", () => ({ watchMoves: () => {} }));
vi.mock("@/lib/nodes/node-update.service", () => ({ watchRunnerUpdates: () => {} }));
vi.mock("@/lib/services/port-reservations", () => ({ assignPortKeys: async () => ({ assigned: 0, shared: [], indexed: true }) }));
vi.mock("@/lib/hosts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hosts")>()),
  removeLeftoverProbes: async () => 0,
}));

const CASES: [string, string | undefined, string, RegExp | null][] = [
  ["true", "true", "Server hardening: on (AETHERA_SERVER_HARDENING=true)", null],
  ["false", "false", "Server hardening: off (AETHERA_SERVER_HARDENING=false)", null],
  ["a word it does not know", "aus", "Server hardening: on (AETHERA_SERVER_HARDENING=aus)", /AETHERA_SERVER_HARDENING=aus .*not a word it knows: taken as on/],
  ["unset", undefined, "Server hardening: off (AETHERA_SERVER_HARDENING unset)", /AETHERA_SERVER_HARDENING is unset: off/],
  ["empty", "", "Server hardening: off (AETHERA_SERVER_HARDENING unset)", /AETHERA_SERVER_HARDENING is unset: off/],
];

describe("the line about the setting", () => {
  it.each(CASES)("says it for %s", (_what, value, line, warning) => {
    const said = hardeningStartLog(value);
    expect(said.line).toBe(line);
    if (warning) expect(said.warning).toMatch(warning);
    else expect(said.warning).toBeNull();
  });
});

let dir: string;
const before = { setting: process.env.AETHERA_SERVER_HARDENING, state: process.env.AETHERA_RUNNER_STATE, runtime: process.env.NEXT_RUNTIME };
let logs: string[];
let warnings: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-hardening-log-"));
  process.env.AETHERA_RUNNER_STATE = dir;
  process.env.NEXT_RUNTIME = "nodejs";
  logs = [];
  warnings = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(args.join(" ")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [key, value] of [
    ["AETHERA_SERVER_HARDENING", before.setting],
    ["AETHERA_RUNNER_STATE", before.state],
    ["NEXT_RUNTIME", before.runtime],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

function setSetting(value: string | undefined) {
  if (value === undefined) delete process.env.AETHERA_SERVER_HARDENING;
  else process.env.AETHERA_SERVER_HARDENING = value;
}

describe("a runner that starts", () => {
  it.each(CASES)("says the setting it runs with: %s", async (_what, value, line, warning) => {
    setSetting(value);
    const { main } = await import("@/host/runner/main");
    expect(await main(["run"])).toBe(0);
    expect(logs).toContain(`[aethera] ${line}`);
    if (warning) expect(warnings.join("\n")).toMatch(warning);
    else expect(warnings.join("\n")).not.toMatch(/AETHERA_SERVER_HARDENING/);
  });
});

describe("the panel's start", () => {
  it.each(CASES)("says the setting of its own machine: %s", async (_what, value, line, warning) => {
    setSetting(value);
    const { register } = await import("@/instrumentation");
    await register();
    expect(logs).toContain(`[aethera] ${line}`);
    if (warning) expect(warnings.join("\n")).toMatch(warning);
    else expect(warnings.join("\n")).not.toMatch(/AETHERA_SERVER_HARDENING/);
  });
});
