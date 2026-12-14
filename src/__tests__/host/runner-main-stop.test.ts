import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// `aethera-runner run` ends on SIGTERM or SIGINT: the firewall's list stops
// following Docker then, and its timers end. The local host, the guard, the
// backup sweep and the runner's connection are stood in for.

const fake = vi.hoisted(() => ({
  firewallStop: vi.fn(),
  runnerSignal: null as AbortSignal | null,
}));

vi.mock("@/host/local", () => ({
  createLocalHost: () => ({
    firewall: { start: vi.fn(async () => undefined), stop: fake.firewallStop },
    routing: { start: vi.fn(async () => undefined) },
  }),
}));
vi.mock("@/host/guard", () => ({ guardHost: (local: unknown) => local }));
vi.mock("@/host/runner/sweep", () => ({ keepBackupFolderClean: vi.fn(), removeLeftoverProbes: vi.fn(async () => {}) }));
vi.mock("@/host/runner/runner", () => ({
  runRunner: vi.fn(async (options: { signal: AbortSignal }) => {
    fake.runnerSignal = options.signal;
    await new Promise<void>((resolve) => options.signal.addEventListener("abort", () => resolve(), { once: true }));
  }),
}));

const { main } = await import("@/host/runner/main");

let dir: string;
const before = process.env.AETHERA_RUNNER_STATE;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-main-"));
  process.env.AETHERA_RUNNER_STATE = dir;
  fake.firewallStop.mockClear();
  fake.runnerSignal = null;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (before === undefined) delete process.env.AETHERA_RUNNER_STATE;
  else process.env.AETHERA_RUNNER_STATE = before;
  await rm(dir, { recursive: true, force: true });
});

describe("aethera-runner run", () => {
  it.each(["SIGTERM", "SIGINT"] as const)("stops the firewall's list on %s", async (signal) => {
    const handlers = new Map<string, () => void>();
    vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
      handlers.set(event, listener);
      return process;
    }) as typeof process.once);

    const ran = main(["run"]);
    await vi.waitFor(() => expect(fake.runnerSignal).not.toBeNull());
    expect(fake.firewallStop).not.toHaveBeenCalled();

    handlers.get(signal)!();
    expect(await ran).toBe(0);
    expect(fake.runnerSignal!.aborted).toBe(true);
    expect(fake.firewallStop).toHaveBeenCalledTimes(1);
  });
});
