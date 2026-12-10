import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// The panel can come up before Docker does (host reboot), or Docker can be
// restarted under it. This file has its own listener: the listener starts
// once per process.

let dockerDownFor = 3;
const mockSubscribeEvents = vi.fn(async () => new EventEmitter());
const mockSyncAll = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/docker/orchestrator", () => ({
  getDockerClient: vi.fn(async () => {
    if (dockerDownFor > 0) {
      dockerDownFor -= 1;
      throw new Error("Docker socket not found");
    }
    return {};
  }),
}));

vi.mock("@pruefertit/docker-orchestrator", () => ({
  subscribeEvents: () => mockSubscribeEvents(),
  stopContainer: vi.fn(),
}));

vi.mock("@/lib/docker/status-sync", () => ({
  syncAllServerStatuses: () => mockSyncAll(),
  syncServerStatus: vi.fn(),
}));

vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn(),
}));

// The panel's own routing has no database or router here.
vi.mock("@/lib/routing/routes-sync", () => ({
  syncRoutes: vi.fn(async () => null),
  forgetRoutes: vi.fn(),
  playersDomainOf: vi.fn(async () => null),
  lastRoutingState: vi.fn(() => null),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("startEventListener while Docker is down", () => {
  it("keeps trying until Docker answers, and says so once instead of on every attempt", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { startEventListener } = await import("@/lib/docker/event-listener");

    await startEventListener();
    expect(mockSubscribeEvents).not.toHaveBeenCalled();

    // Docker stays down for two more attempts, then answers.
    await vi.advanceTimersByTimeAsync(15_000);

    expect(mockSubscribeEvents).toHaveBeenCalledTimes(1);
    // Whatever happened to the servers in the meantime is picked up now.
    expect(mockSyncAll).toHaveBeenCalledTimes(1);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Docker is not reachable");
    expect(info).toHaveBeenCalledWith("[event-listener] Docker is reachable again");
  });
});
