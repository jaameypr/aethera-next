import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// The port probes a check left on a machine (the panel or a runner stopped
// in the middle of one) are removed when the program starts again: by the
// panel for its own machine (instrumentation.ts calls lib/hosts), and by a
// node's runner for its own (`aethera-runner run`).

const local = vi.hoisted(() => ({
  removeLeftovers: (async () => 0) as () => Promise<number>,
}));

vi.mock("@/host/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/local")>()),
  createLocalHost: () => ({
    ports: { removeLeftovers: () => local.removeLeftovers(), check: async () => ({ status: "free" }) },
    routing: { start: async () => {} },
  }),
}));
// The runner's start, without a panel to talk to and without its sweeps.
vi.mock("@/host/guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/guard")>()),
  guardHost: (host: unknown) => host,
}));
vi.mock("@/host/runner/runner", () => ({ runRunner: async () => {} }));
vi.mock("@/host/runner/sweep", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/runner/sweep")>()),
  keepBackupFolderClean: () => {},
}));

let dir: string;
const stateBefore = process.env.AETHERA_RUNNER_STATE;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-leftover-probes-"));
  process.env.AETHERA_RUNNER_STATE = dir;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.AETHERA_LOCAL_HOST;
  if (stateBefore === undefined) delete process.env.AETHERA_RUNNER_STATE;
  else process.env.AETHERA_RUNNER_STATE = stateBefore;
  await rm(dir, { recursive: true, force: true });
});

describe("a runner that starts", () => {
  it("removes the port probes a check left on its machine", async () => {
    const removing = vi.fn(async () => 1);
    local.removeLeftovers = removing;
    const { main } = await import("@/host/runner/main");

    expect(await main(["run"])).toBe(0);

    expect(removing).toHaveBeenCalledTimes(1);
  });
});

describe("the panel's removal of left-over probes on its own machine", () => {
  it("removes them there, and says how many", async () => {
    const removing = vi.fn(async () => 2);
    local.removeLeftovers = removing;
    const { removeLeftoverProbes } = await import("@/lib/hosts");

    expect(await removeLeftoverProbes()).toBe(2);
    expect(removing).toHaveBeenCalledTimes(1);
  });

  it("asks nothing of a machine that takes no servers: its runner removes them there", async () => {
    process.env.AETHERA_LOCAL_HOST = "off";
    const removing = vi.fn(async () => 2);
    local.removeLeftovers = removing;
    const { removeLeftoverProbes } = await import("@/lib/hosts");

    expect(await removeLeftoverProbes()).toBe(0);
    expect(removing).not.toHaveBeenCalled();
  });
});
