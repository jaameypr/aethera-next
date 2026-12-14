import { describe, it, expect } from "vitest";
import {
  describeExit,
  reconcileStatus,
  type ContainerObservation,
  type ServerStatus,
} from "@/lib/docker/server-state";

const running: ContainerObservation = {
  kind: "present",
  running: true,
  exitCode: 0,
  oomKilled: false,
  state: "running",
  labels: {},
};

function exited(exitCode: number, oomKilled = false): ContainerObservation {
  return { kind: "present", running: false, exitCode, oomKilled, state: "exited", labels: {} };
}

function server(status: ServerStatus, opts: { container?: boolean; active?: boolean } = {}) {
  return {
    status,
    hasContainerId: opts.container ?? true,
    operationActive: opts.active ?? false,
  };
}

describe("reconcileStatus", () => {
  it("changes nothing when Docker cannot be reached", () => {
    for (const status of ["running", "stopped", "error", "starting", "stopping"] as const) {
      expect(reconcileStatus(server(status), { kind: "unavailable" })).toBeNull();
    }
  });

  it("leaves a start or stop that is still in progress alone", () => {
    expect(reconcileStatus(server("starting", { active: true }), { kind: "missing" })).toBeNull();
    expect(reconcileStatus(server("stopping", { active: true }), running)).toBeNull();
  });

  it("reports a crash as an error, with the exit code", () => {
    expect(reconcileStatus(server("running"), exited(1))).toEqual({
      status: "error",
      containerStatus: "crashed (exit 1)",
    });
  });

  it("names an out-of-memory kill", () => {
    expect(reconcileStatus(server("running"), exited(137, true))).toEqual({
      status: "error",
      containerStatus: "out of memory (exit 137)",
    });
  });

  it("reports a clean exit as stopped", () => {
    expect(reconcileStatus(server("running"), exited(0))).toEqual({
      status: "stopped",
      containerStatus: "exited",
    });
  });

  it("keeps a crashed server in error instead of turning it into stopped", () => {
    expect(reconcileStatus(server("error"), exited(1))).toBeNull();
  });

  it("notices a server that is running although the panel thinks otherwise", () => {
    expect(reconcileStatus(server("stopped"), running)).toEqual({
      status: "running",
      containerStatus: "running",
    });
    expect(reconcileStatus(server("error"), running)).toEqual({
      status: "running",
      containerStatus: "running",
    });
  });

  it("is quiet when panel and Docker agree", () => {
    expect(reconcileStatus(server("running"), running)).toBeNull();
    expect(reconcileStatus(server("stopped"), exited(0))).toBeNull();
    expect(reconcileStatus(server("stopped", { container: false }), { kind: "missing" })).toBeNull();
  });

  it("marks a server whose container was removed as stopped and forgets the id", () => {
    expect(reconcileStatus(server("running"), { kind: "missing" })).toEqual({
      status: "stopped",
      containerStatus: null,
      clearContainer: true,
    });
  });

  it("keeps the failure reason when a failed server has no container", () => {
    expect(reconcileStatus(server("error"), { kind: "missing" })).toEqual({
      clearContainer: true,
    });
    expect(reconcileStatus(server("error", { container: false }), { kind: "missing" })).toBeNull();
  });

  describe("status left behind by a panel restart", () => {
    it("resolves an abandoned start from the container", () => {
      expect(reconcileStatus(server("starting"), running)?.status).toBe("running");
      expect(reconcileStatus(server("starting"), exited(1))?.status).toBe("error");
      expect(reconcileStatus(server("starting", { container: false }), { kind: "missing" })).toEqual({
        status: "error",
        containerStatus: "start was interrupted",
      });
    });

    it("resolves an abandoned stop from the container", () => {
      expect(reconcileStatus(server("stopping"), running)?.status).toBe("running");
      expect(reconcileStatus(server("stopping"), exited(143))?.status).toBe("stopped");
      expect(reconcileStatus(server("stopping"), { kind: "missing" })?.status).toBe("stopped");
    });
  });
});

describe("describeExit", () => {
  it("describes exits", () => {
    expect(describeExit(0)).toBe("exited");
    expect(describeExit(1)).toBe("crashed (exit 1)");
    expect(describeExit(137, true)).toBe("out of memory (exit 137)");
  });
});
